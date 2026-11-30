import { Router, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Customer } from '../models/Customer';
import { Group } from '../models/Group';
import { Loan } from '../models/Loan';
import { Installment } from '../models/Installment';
import { Payment } from '../models/Payment';
import { FollowUp } from '../models/FollowUp';
import { Branch } from '../models/Branch';
import { BranchTransfer } from '../models/BranchTransfer';
import { CashTransaction } from '../models/CashTransaction';
import { Expense } from '../models/Expense';
import { getRouteDateForWeekday, invalidateCollectionsCache } from './collectionRoutes';
import { getPendingOverdueRegister, getPendingOverdueSummary } from '../services/pendingService';
import { getFullDailyLedger, onLedgerCacheInvalidate } from './cashbookRoutes';
import { authenticate } from '../middleware/auth';
import { enforceBranchScope, requirePageAccess, requireRole } from '../middleware/roles';
import { withTenant } from '../config/tenantContext';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);
router.use(requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'));
router.use(requirePageAccess('dashboard'));

const DASHBOARD_CACHE_TTL_MS = 20 * 1000;
const dashboardMetricsCache = new Map<string, { metrics: any; expiresAt: number }>();

export function invalidateDashboardCache(branchId?: any) {
  invalidateCollectionsCache(branchId);
  if (!branchId) {
    dashboardMetricsCache.clear();
    return;
  }
  const bStr = String((branchId as any)?._id || branchId);
  dashboardMetricsCache.delete(bStr);
  dashboardMetricsCache.delete('ALL');
}

onLedgerCacheInvalidate(invalidateDashboardCache);

const getIstDateKey = (): string => {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0];
};

const getIstWeekday = (): string => {
  const dayNames = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
  const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
  return dayNames[istNow.getUTCDay()];
};

async function computeBranchMetrics(targetBranchId: any, todayDateKey: string, knownBranchCode?: string) {
  const query: any = targetBranchId ? { branchId: targetBranchId } : {};
  const aggBranchMatch: any = targetBranchId
    ? { branchId: new mongoose.Types.ObjectId(String(targetBranchId)) }
    : {};

  const currentWeekday = getIstWeekday();
  const { startOfDay: todayRouteStart, endOfDay: todayRouteEnd } = getRouteDateForWeekday(currentWeekday);

  // Run all independent portfolio, route-group, pending-summary, transfer, and vault-ledger queries concurrently
  const [
    selectedBranch,
    totalCustomers,
    activeGroups,
    activeLoans,
    loanFinancialsAgg,
    routeGroups,
    pendingData,
    pendingApprovals,
    trfIn,
    trfOut,
    ledgerSummary
  ] = await Promise.all([
    targetBranchId ? Branch.findById(targetBranchId).lean() : Promise.resolve(null),
    Customer.countDocuments(query),
    Group.countDocuments({ ...query, status: 'LIVE' }),
    Loan.countDocuments({ ...query, status: { $in: ['ACTIVE', 'OVERDUE'] } }),
    Loan.aggregate([
      {
        $match: {
          ...aggBranchMatch,
          status: { $in: ['ACTIVE', 'OVERDUE', 'CLOSED', 'SETTLED', 'BAD_DEBT'] }
        }
      },
      {
        $group: {
          _id: null,
          totalMembersGiven: { $sum: 1 },
          totalLoanAmountGiven: { $sum: '$principal' },
          totalDocCharges: { $sum: { $ifNull: ['$docCharges', 0] } },
          totalInterest: { $sum: { $ifNull: ['$interestAmount', 0] } },
          totalCollectedWithSavings: { $sum: { $ifNull: ['$totalPaid', 0] } },
          totalPrincipalOutstanding: {
            $sum: {
              $cond: [
                { $in: ['$status', ['ACTIVE', 'OVERDUE']] },
                { $ifNull: ['$outstandingPrincipal', 0] },
                0
              ]
            }
          },
          totalRouteBalance: {
            $sum: {
              $cond: [
                { $in: ['$status', ['ACTIVE', 'OVERDUE']] },
                {
                  $cond: [
                    { $ne: [{ $type: '$outstandingTotal' }, 'missing'] },
                    { $ifNull: ['$outstandingTotal', 0] },
                    {
                      $max: [
                        0,
                        {
                          $subtract: [
                            { $add: ['$principal', '$interestAmount', { $ifNull: ['$savingsAmount', 0] }] },
                            { $ifNull: ['$totalPaid', 0] }
                          ]
                        }
                      ]
                    }
                  ]
                },
                0
              ]
            }
          },
          totalCollectedAmount: {
            $sum: {
              $cond: [
                { $in: ['$status', ['ACTIVE', 'OVERDUE']] },
                { $ifNull: ['$totalPaid', 0] },
                {
                  $cond: [
                    { $gt: [{ $ifNull: ['$totalPaid', 0] }, { $add: ['$principal', '$interestAmount'] }] },
                    { $max: [0, { $subtract: [{ $ifNull: ['$totalPaid', 0] }, { $ifNull: ['$savingsAmount', 0] }] }] },
                    { $ifNull: ['$totalPaid', 0] }
                  ]
                }
              ]
            }
          }
        }
      }
    ]),
    Group.find({
      ...query,
      collectionDay: currentWeekday,
      status: { $ne: 'CLOSED' }
    }).select('_id').lean(),
    getPendingOverdueSummary(targetBranchId || undefined),
    Loan.countDocuments({ ...query, status: 'SUBMITTED' }),
    targetBranchId ? withTenant('PL', () => BranchTransfer.aggregate([
      { $match: { destinationBranchId: new mongoose.Types.ObjectId(String(targetBranchId)), status: 'COMPLETED' } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ])) : Promise.resolve([]),
    targetBranchId ? withTenant('PL', () => BranchTransfer.aggregate([
      { $match: { sourceBranchId: new mongoose.Types.ObjectId(String(targetBranchId)), status: 'COMPLETED' } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ])) : Promise.resolve([]),
    targetBranchId
      ? getFullDailyLedger(targetBranchId, todayDateKey, true, knownBranchCode).catch(() => null)
      : Promise.resolve(null)
  ]);

  const fin = loanFinancialsAgg[0] || {
    totalMembersGiven: 0,
    totalLoanAmountGiven: 0,
    totalDocCharges: 0,
    totalInterest: 0,
    totalCollectedWithSavings: 0,
    totalPrincipalOutstanding: 0,
    totalRouteBalance: 0,
    totalCollectedAmount: 0
  };

  const totalLoanAmountGiven = fin.totalLoanAmountGiven;
  const totalDocCharges = fin.totalDocCharges;
  const totalInterest = fin.totalInterest;
  const totalCollectedWithSavings = fin.totalCollectedWithSavings;
  const totalPrincipalOutstanding = fin.totalPrincipalOutstanding;
  const totalRouteBalance = fin.totalRouteBalance;
  const totalRepaymentWithSavings = fin.totalRouteBalance;
  const totalCollectedAmount = fin.totalCollectedAmount;
  const totalMembersGiven = fin.totalMembersGiven;

  const totalContractualPayable = totalLoanAmountGiven + totalInterest;
  const totalBalanceCollection = Math.max(0, totalContractualPayable - totalCollectedAmount);
  const totalRepaymentOutstanding = totalBalanceCollection;

  // Today's collections and shortfall matching active daily route register in IST
  const routeGroupIds = routeGroups.map(g => g._id);
  let todayActual = 0;
  let todayExpected = 0;

  if (routeGroupIds.length > 0) {
    const todayRoutePayments = await Payment.find({
      groupId: { $in: routeGroupIds },
      paymentDate: { $gte: todayRouteStart, $lte: todayRouteEnd },
      isReversed: false
    }).select('loanId amount').lean();

    const paidLoanIds = todayRoutePayments.map(p => p.loanId).filter(Boolean);

    const routeLoans = await Loan.find({
      groupId: { $in: routeGroupIds },
      $or: [
        { status: { $in: ['ACTIVE', 'OVERDUE', 'BAD_DEBT'] } },
        { _id: { $in: paidLoanIds } }
      ]
    }).select('_id status outstandingTotal disbursedDate').lean();

    const routeLoanIds = routeLoans.map(l => l._id);
    const targetInstallments = routeLoanIds.length > 0
      ? await Installment.find({ loanId: { $in: routeLoanIds } })
          .select('loanId dueDate expectedAmount balanceAmount installmentNumber')
          .sort({ installmentNumber: 1 })
          .lean()
      : [];

    const instMap = new Map<string, any[]>();
    for (const inst of targetInstallments) {
      const k = String(inst.loanId);
      let arr = instMap.get(k);
      if (!arr) {
        arr = [];
        instMap.set(k, arr);
      }
      arr.push(inst);
    }

    const paymentsByLoan = new Map<string, number>();
    todayRoutePayments.forEach(p => {
      todayActual += p.amount;
      const lid = String(p.loanId);
      paymentsByLoan.set(lid, (paymentsByLoan.get(lid) || 0) + p.amount);
    });

    const todayEndTs = todayRouteEnd.getTime();
    const todayStartTs = todayRouteStart.getTime();

    for (const loan of routeLoans) {
      const lid = String(loan._id);
      const paidOnDate = paymentsByLoan.get(lid) || 0;
      const loanDisbursedTime = loan.disbursedDate ? new Date(loan.disbursedDate).getTime() : 0;
      if (loanDisbursedTime > todayEndTs && paidOnDate <= 0) {
        continue;
      }

      const loanInsts = instMap.get(lid) || [];
      const scheduledThisWeek = loanInsts.find(i => {
        if (!i.dueDate) return false;
        const t = new Date(i.dueDate).getTime();
        return t >= todayStartTs && t <= todayEndTs;
      });
      const regularWeeklyAmount = scheduledThisWeek?.expectedAmount || loanInsts.find(i => (i.balanceAmount || 0) > 0)?.expectedAmount || loanInsts[0]?.expectedAmount || 0;
      const isClosedOrSettled = (loan.status === 'CLOSED' || loan.status === 'SETTLED' || (loan.outstandingTotal || 0) <= 0);

      if (isClosedOrSettled) {
        if (paidOnDate > 0) todayExpected += paidOnDate;
      } else {
        todayExpected += (regularWeeklyAmount || paidOnDate);
      }
    }
  }

  const todayShortfall = Math.max(0, todayExpected - todayActual);
  const totalOverdue = pendingData.totalActualPending;
  const totalBalancePending = pendingData.totalBalancePending;

  let interBranchBalance = 0;
  if (targetBranchId) {
    const inAmt = trfIn[0]?.total || 0;
    const outAmt = trfOut[0]?.total || 0;
    interBranchBalance = Math.abs(inAmt - outAmt);
  }

  const totalCashBalance = ledgerSummary
    ? Math.max(0, ledgerSummary.closingBalance || 0)
    : Math.max(0, selectedBranch?.cashBalance || 0);
  const totalBankBalance = Math.max(0, selectedBranch?.bankBalance || 0);

  return {
    totalCustomers,
    activeGroups,
    activeLoans,
    totalLoanAmountGiven,
    totalMembersGiven,
    totalDocCharges,
    totalInterest,
    totalContractualPayable,
    totalCollectedAmount,
    totalBalanceCollection,
    totalRouteBalance,
    totalOutstanding: totalCashBalance + totalBalanceCollection,
    totalPrincipalOutstanding,
    totalRepaymentOutstanding,
    totalCollectedWithSavings,
    totalRepaymentWithSavings,
    todayExpected,
    todayActual,
    todayShortfall,
    totalOverdue,
    totalBalancePending,
    pendingApprovals,
    totalCashBalance,
    totalBankBalance,
    interBranchBalance
  };
}

router.get('/metrics', async (req: Request, res: Response) => {
  try {
    const { branchId } = req.query;
    let targetBranchId: any = undefined;

    if (req.user?.role !== 'MAIN_ADMIN' && req.user?.role !== 'BRANCH_ADMIN') {
      targetBranchId = req.user?.branchId;
    } else if (branchId && branchId !== 'undefined' && branchId !== 'null' && branchId !== '' && branchId !== 'ALL') {
      targetBranchId = branchId;
    }

    const cacheKey = targetBranchId ? String(targetBranchId) : 'ALL';
    const forceRefresh = req.headers['x-force-refresh'] === '1';
    const cached = forceRefresh ? undefined : dashboardMetricsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json({ success: true, metrics: cached.metrics });
      return;
    }

    const todayDateKey = getIstDateKey();

    if (targetBranchId) {
      const metrics = await withTenant(String(targetBranchId), () => computeBranchMetrics(targetBranchId, todayDateKey));
      dashboardMetricsCache.set(cacheKey, { metrics, expiresAt: Date.now() + DASHBOARD_CACHE_TTL_MS });
      res.json({ success: true, metrics });
      return;
    }

    // Consolidated across all active branches
    const branches = await withTenant('PL', () => Branch.find({ active: true }).select('_id code').lean());
    const perBranchMetrics = await Promise.all(
      branches.map((b: any) => withTenant(String(b._id), () => computeBranchMetrics(b._id, todayDateKey, b.code)))
    );

    const sumField = (key: keyof (typeof perBranchMetrics)[number]) =>
      perBranchMetrics.reduce((s, m) => s + (Number(m[key]) || 0), 0);

    const totalLoanAmountGiven = sumField('totalLoanAmountGiven');
    const totalInterest = sumField('totalInterest');
    const totalCollectedAmount = sumField('totalCollectedAmount');
    const totalContractualPayable = totalLoanAmountGiven + totalInterest;
    const totalBalanceCollection = Math.max(0, totalContractualPayable - totalCollectedAmount);
    const totalCashBalance = sumField('totalCashBalance');
    const todayExpected = sumField('todayExpected');
    const todayActual = sumField('todayActual');

    const consolidatedMetrics = {
      totalCustomers: sumField('totalCustomers'),
      activeGroups: sumField('activeGroups'),
      activeLoans: sumField('activeLoans'),
      totalLoanAmountGiven,
      totalMembersGiven: sumField('totalMembersGiven'),
      totalDocCharges: sumField('totalDocCharges'),
      totalInterest,
      totalContractualPayable,
      totalCollectedAmount,
      totalBalanceCollection,
      totalRouteBalance: sumField('totalRouteBalance'),
      totalOutstanding: totalCashBalance + totalBalanceCollection,
      totalPrincipalOutstanding: sumField('totalPrincipalOutstanding'),
      totalRepaymentOutstanding: totalBalanceCollection,
      totalCollectedWithSavings: sumField('totalCollectedWithSavings'),
      totalRepaymentWithSavings: sumField('totalRepaymentWithSavings'),
      todayExpected,
      todayActual,
      todayShortfall: Math.max(0, todayExpected - todayActual),
      totalOverdue: sumField('totalOverdue'),
      totalBalancePending: sumField('totalBalancePending'),
      pendingApprovals: sumField('pendingApprovals'),
      totalCashBalance,
      totalBankBalance: sumField('totalBankBalance'),
      interBranchBalance: 0
    };

    dashboardMetricsCache.set('ALL', { metrics: consolidatedMetrics, expiresAt: Date.now() + DASHBOARD_CACHE_TTL_MS });
    res.json({ success: true, metrics: consolidatedMetrics });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

async function computeTenantCharts(targetBranchId?: any) {
  const query: any = targetBranchId ? { branchId: targetBranchId } : {};
  const aggBranchMatch: any = targetBranchId
    ? { branchId: new mongoose.Types.ObjectId(String(targetBranchId)) }
    : {};

  const weekdayDistribution = await Group.aggregate([
    { $match: { ...aggBranchMatch, status: 'LIVE' } },
    { $group: { _id: '$collectionDay', count: { $sum: 1 }, totalMembers: { $sum: '$totalMembers' } } }
  ]);

  const pendingData = await getPendingOverdueRegister({
    branchId: targetBranchId || undefined
  });

  const ageing: Record<string, number> = {
    '1 Week': 0,
    '2 Weeks': 0,
    '3 Weeks': 0,
    '4+ Weeks': 0
  };
  pendingData.followUps.forEach(f => {
    if (f.overdueWeeks <= 1) ageing['1 Week'] += f.actualPending;
    else if (f.overdueWeeks === 2) ageing['2 Weeks'] += f.actualPending;
    else if (f.overdueWeeks === 3) ageing['3 Weeks'] += f.actualPending;
    else ageing['4+ Weeks'] += f.actualPending;
  });

  const loanStatuses = await Loan.aggregate([
    { $match: aggBranchMatch },
    { $group: { _id: '$status', count: { $sum: 1 }, totalPrincipal: { $sum: '$principal' } } }
  ]);

  const istToday = new Date(`${getIstDateKey()}T23:59:59.999+05:30`);
  const recentPayments = await Payment.find({
    ...query,
    isReversed: false,
    paymentDate: { $lte: istToday },
    remarks: { $not: /Early Settlement/i }
  })
    .populate('customerId', 'name phone')
    .populate('groupId', 'name')
    .sort({ paymentDate: -1, createdAt: -1 })
    .limit(8)
    .lean();

  const priorityFollowups = pendingData.followUps.slice(0, 6);

  return { weekdayDistribution, ageing, loanStatuses, recentPayments, priorityFollowups };
}

router.get('/charts', async (req: Request, res: Response) => {
  try {
    const { branchId } = req.query;
    let targetBranchId: any = undefined;

    if (req.user?.role !== 'MAIN_ADMIN' && req.user?.role !== 'BRANCH_ADMIN') {
      targetBranchId = req.user?.branchId;
    } else if (branchId && branchId !== 'undefined' && branchId !== 'null' && branchId !== '' && branchId !== 'ALL') {
      targetBranchId = branchId;
    }

    let weekdayDistribution: any[] = [];
    let ageingBuckets: any[] = [];
    let loanStatuses: any[] = [];
    let recentPayments: any[] = [];
    let priorityFollowups: any[] = [];

    if (targetBranchId) {
      const data = await withTenant(String(targetBranchId), () => computeTenantCharts(targetBranchId));
      weekdayDistribution = data.weekdayDistribution;
      ageingBuckets = Object.entries(data.ageing).map(([bucket, amount]) => ({ bucket, amount }));
      loanStatuses = data.loanStatuses;
      recentPayments = data.recentPayments;
      priorityFollowups = data.priorityFollowups;
    } else {
      const [plData, mdData] = await Promise.all([
        withTenant('PL', () => computeTenantCharts(undefined)),
        withTenant('MD', () => computeTenantCharts(undefined))
      ]);

      const weekdayMap = new Map<string, { _id: string; count: number; totalMembers: number }>();
      for (const item of [...plData.weekdayDistribution, ...mdData.weekdayDistribution]) {
        const cur = weekdayMap.get(item._id) || { _id: item._id, count: 0, totalMembers: 0 };
        cur.count += item.count || 0;
        cur.totalMembers += item.totalMembers || 0;
        weekdayMap.set(item._id, cur);
      }
      weekdayDistribution = Array.from(weekdayMap.values());

      ageingBuckets = ['1 Week', '2 Weeks', '3 Weeks', '4+ Weeks'].map(bucket => ({
        bucket,
        amount: (plData.ageing[bucket] || 0) + (mdData.ageing[bucket] || 0)
      }));

      const statusMap = new Map<string, { _id: string; count: number; totalPrincipal: number }>();
      for (const s of [...plData.loanStatuses, ...mdData.loanStatuses]) {
        const cur = statusMap.get(s._id) || { _id: s._id, count: 0, totalPrincipal: 0 };
        cur.count += s.count || 0;
        cur.totalPrincipal += s.totalPrincipal || 0;
        statusMap.set(s._id, cur);
      }
      loanStatuses = Array.from(statusMap.values());

      recentPayments = [...plData.recentPayments, ...mdData.recentPayments]
        .sort((a: any, b: any) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime())
        .slice(0, 8);

      priorityFollowups = [...plData.priorityFollowups, ...mdData.priorityFollowups]
        .sort((a: any, b: any) => (b.overdueWeeks - a.overdueWeeks) || (b.actualPending - a.actualPending))
        .slice(0, 6);
    }

    // Branch performance comparison (for Admin / Manager)
    const branchComparison: any[] = [];
    const todayDateKey = getIstDateKey();
    if (req.user?.role === 'MAIN_ADMIN' || req.user?.role === 'BRANCH_ADMIN' || req.user?.role === 'BRANCH_MANAGER') {
      const branchFilter: any = { active: true };
      if (req.user?.role === 'BRANCH_MANAGER' && req.user?.branchId) {
        branchFilter._id = req.user.branchId;
      }
      const branches = await withTenant('PL', () => Branch.find(branchFilter).lean());
      for (const b of branches) {
        await withTenant(String(b._id), async () => {
          const bLoans = await Loan.countDocuments({ branchId: b._id, status: { $in: ['ACTIVE', 'OVERDUE'] } });
          const bCust = await Customer.countDocuments({ branchId: b._id });
          let realCash = Math.max(0, b.cashBalance || 0);
          try {
            const ledger = await getFullDailyLedger(b._id, todayDateKey, true, b.code);
            realCash = Math.max(0, ledger.closingBalance || 0);
          } catch {
            // fallback to stored cashBalance
          }
          branchComparison.push({
            branchName: b.name,
            cashBalance: realCash,
            bankBalance: b.bankBalance,
            activeLoans: bLoans,
            customers: bCust
          });
        });
      }
    }

    res.json({
      success: true,
      charts: {
        weekdayDistribution,
        ageingBuckets,
        loanStatuses,
        recentPayments,
        priorityFollowups,
        branchComparison
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
