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
import { getRouteDateForWeekday } from './collectionRoutes';
import { getPendingOverdueRegister } from '../services/pendingService';
import { getFullDailyLedger } from './cashbookRoutes';
import { authenticate } from '../middleware/auth';
import { enforceBranchScope, requireRole } from '../middleware/roles';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);
router.use(requireRole('MAIN_ADMIN', 'BRANCH_MANAGER'));

router.get('/metrics', async (req: Request, res: Response) => {
  try {
    const { branchId } = req.query;
    const query: any = {};

    if (req.user?.role !== 'MAIN_ADMIN') {
      query.branchId = req.user?.branchId;
    } else if (branchId && branchId !== 'undefined' && branchId !== 'null' && branchId !== '') {
      query.branchId = branchId;
    }

    const aggBranchMatch: any = {};
    if (query.branchId) {
      aggBranchMatch.branchId = new mongoose.Types.ObjectId(String(query.branchId));
    }

    // 1-4. Fetch counts and aggregated loan financials natively in parallel
    const [
      selectedBranch,
      totalCustomers,
      activeGroups,
      activeLoans,
      loanFinancialsAgg
    ] = await Promise.all([
      query.branchId ? Branch.findById(query.branchId) : null,
      Customer.countDocuments(query),
      Group.countDocuments({ ...query, status: 'LIVE' }),
      Loan.countDocuments({ ...query, status: { $in: ['ACTIVE', 'OVERDUE'] } }),
      Loan.aggregate([
        {
          $match: {
            ...aggBranchMatch,
            status: { $in: ['ACTIVE', 'OVERDUE', 'CLOSED', 'SETTLED'] }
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
      ])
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

    // Contractual Loan + Interest contract
    const totalContractualPayable = totalLoanAmountGiven + totalInterest;
    // Canonical balance: Loan + Interest contract minus Total Collected
    const totalBalanceCollection = Math.max(0, totalContractualPayable - totalCollectedAmount);
    const totalRepaymentOutstanding = totalBalanceCollection;

    // 5. Today's collections and shortfall matching the active daily route register
    const dayNames = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
    const currentWeekday = dayNames[new Date().getDay()];
    const { targetDate, startOfDay: todayRouteStart, endOfDay: todayRouteEnd } = getRouteDateForWeekday(currentWeekday);

    const routeGroups = await Group.find({
      ...query,
      collectionDay: currentWeekday,
      status: { $ne: 'CLOSED' }
    }).select('_id').lean();
    const routeGroupIds = routeGroups.map(g => g._id);

    const activeRouteLoans = await Loan.find({
      groupId: { $in: routeGroupIds },
      status: { $in: ['ACTIVE', 'OVERDUE'] }
    }).select('_id').lean();
    const activeRouteLoanIds = activeRouteLoans.map(l => l._id);

    // Batch query installments and payments for today's route with selective projections
    const [targetInstallments, todayRoutePayments] = await Promise.all([
      Installment.find({
        loanId: { $in: activeRouteLoanIds },
        $or: [
          { dueDate: { $gte: todayRouteStart, $lte: todayRouteEnd } },
          { paidDate: { $gte: todayRouteStart, $lte: todayRouteEnd } },
          { status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] } }
        ]
      }).select('loanId dueDate paidDate status expectedAmount balanceAmount installmentNumber').sort({ installmentNumber: 1 }).lean(),
      Payment.find({
        groupId: { $in: routeGroupIds },
        paymentDate: { $gte: todayRouteStart, $lte: todayRouteEnd },
        isReversed: false
      }).select('amount').lean()
    ]);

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

    const todayStartTs = todayRouteStart.getTime();
    const todayEndTs = todayRouteEnd.getTime();
    let todayExpected = 0;

    for (const loanId of activeRouteLoanIds) {
      const loanInsts = instMap.get(String(loanId)) || [];
      let targetInst = loanInsts.find(i => {
        if (!i.dueDate) return false;
        const t = new Date(i.dueDate).getTime();
        return t >= todayStartTs && t <= todayEndTs;
      });
      if (!targetInst) {
        targetInst = loanInsts.find(i => {
          if (!i.paidDate) return false;
          const t = new Date(i.paidDate).getTime();
          return t >= todayStartTs && t <= todayEndTs;
        });
      }
      if (targetInst) {
        todayExpected += targetInst.expectedAmount;
      } else {
        const nextPendingInst = loanInsts.find(i => ['PENDING', 'PARTIAL', 'OVERDUE'].includes(i.status));
        if (nextPendingInst) {
          todayExpected += nextPendingInst.balanceAmount;
        }
      }
    }

    let todayActual = 0;
    todayRoutePayments.forEach(p => {
      todayActual += p.amount;
    });

    const todayShortfall = Math.max(0, todayExpected - todayActual);

    // 6. Dynamic Overdue calculation from shared pendingService (matching Pending & Overdue tab to the exact rupee)
    const pollachiBranch = await Branch.findOne({ code: 'POLLACHI' });
    const targetBranchId = query.branchId ? query.branchId : pollachiBranch?._id;

    const [pendingData, pendingApprovals, trfIn, trfOut] = await Promise.all([
      getPendingOverdueRegister({
        branchId: targetBranchId && targetBranchId !== 'ALL' ? targetBranchId : undefined
      }),
      Loan.countDocuments({ ...query, status: 'SUBMITTED' }),
      targetBranchId ? BranchTransfer.aggregate([
        { $match: { destinationBranchId: targetBranchId } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]) : Promise.resolve([]),
      targetBranchId ? BranchTransfer.aggregate([
        { $match: { sourceBranchId: targetBranchId } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]) : Promise.resolve([])
    ]);

    const totalOverdue = pendingData.summary.totalActualPending;
    const totalBalancePending = pendingData.summary.totalBalancePending;

    // 8. Dynamic Inter-branch liquidity transfer calculation
    let interBranchBalance = 0;
    if (targetBranchId) {
      const inAmt = trfIn[0]?.total || 0;
      const outAmt = trfOut[0]?.total || 0;
      interBranchBalance = Math.abs(inAmt - outAmt);
    }

    // 9. Branch cash & bank balances from verified vault ledger closing records
    const todayDateKey = new Date().toISOString().split('T')[0];
    let totalCashBalance = 0;
    let totalBankBalance = 0;

    if (selectedBranch) {
      try {
        const ledger = await getFullDailyLedger(selectedBranch._id, todayDateKey);
        totalCashBalance = Math.max(0, ledger.closingBalance || 0);
        if (selectedBranch.cashBalance !== totalCashBalance) {
          Branch.findByIdAndUpdate(selectedBranch._id, { cashBalance: totalCashBalance }).catch(() => {});
        }
      } catch (e) {
        totalCashBalance = Math.max(0, selectedBranch.cashBalance || 0);
      }
      totalBankBalance = Math.max(0, selectedBranch.bankBalance || 0);
    } else {
      const branches = await Branch.find();
      for (const b of branches) {
        try {
          const ledger = await getFullDailyLedger(b._id, todayDateKey);
          const bCash = Math.max(0, ledger.closingBalance || 0);
          totalCashBalance += bCash;
          if (b.cashBalance !== bCash) {
            Branch.findByIdAndUpdate(b._id, { cashBalance: bCash }).catch(() => {});
          }
        } catch (e) {
          totalCashBalance += Math.max(0, b.cashBalance || 0);
        }
        totalBankBalance += Math.max(0, b.bankBalance || 0);
      }
    }

    const totalOutstanding = totalCashBalance + totalBalanceCollection;

    res.json({
      success: true,
      metrics: {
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
        totalOutstanding,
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
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/charts', async (req: Request, res: Response) => {
  try {
    const { branchId } = req.query;
    const query: any = {};

    if (req.user?.role !== 'MAIN_ADMIN') {
      query.branchId = req.user?.branchId;
    } else if (branchId && branchId !== 'undefined' && branchId !== 'null' && branchId !== '') {
      query.branchId = branchId;
    }

    const aggBranchMatch: any = {};
    if (query.branchId) {
      aggBranchMatch.branchId = new mongoose.Types.ObjectId(String(query.branchId));
    }

    // 1. Weekday distribution of groups & loans
    const weekdayDistribution = await Group.aggregate([
      { $match: { ...aggBranchMatch, status: 'LIVE' } },
      { $group: { _id: '$collectionDay', count: { $sum: 1 }, totalMembers: { $sum: '$totalMembers' } } }
    ]);

    // 2. Overdue ageing buckets and priority follow-ups derived from shared pendingService
    const pollachiBranch = await Branch.findOne({ code: 'POLLACHI' });
    const targetBranchId = query.branchId ? query.branchId : pollachiBranch?._id;
    const pendingData = await getPendingOverdueRegister({
      branchId: targetBranchId && targetBranchId !== 'ALL' ? targetBranchId : undefined
    });

    const ageing = {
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

    const ageingBuckets = Object.entries(ageing).map(([bucket, amount]) => ({ bucket, amount }));

    // 3. Loan status breakdown
    const loanStatuses = await Loan.aggregate([
      { $match: aggBranchMatch },
      { $group: { _id: '$status', count: { $sum: 1 }, totalPrincipal: { $sum: '$principal' } } }
    ]);

    // 4. Recent payment transactions (excluding early settlements, showing only route collections)
    const now = new Date();
    const todayEnd = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999));

    const recentPayments = await Payment.find({
      ...query,
      isReversed: false,
      paymentDate: { $lte: todayEnd },
      remarks: { $not: /Early Settlement/i }
    })
      .populate('customerId', 'name phone')
      .populate('groupId', 'name')
      .sort({ paymentDate: -1, createdAt: -1 })
      .limit(8);

    // 5. Priority overdue follow-ups matching Pending & Overdue tab
    const priorityFollowups = pendingData.followUps.slice(0, 6);

    // 6. Branch performance comparison (for Admin)
    const branchComparison: any[] = [];
    if (req.user?.role === 'MAIN_ADMIN') {
      const branches = await Branch.find();
      for (const b of branches) {
        const bLoans = await Loan.countDocuments({ branchId: b._id, status: { $in: ['ACTIVE', 'OVERDUE'] } });
        const bCust = await Customer.countDocuments({ branchId: b._id });
        branchComparison.push({
          branchName: b.name,
          cashBalance: b.cashBalance,
          bankBalance: b.bankBalance,
          activeLoans: bLoans,
          customers: bCust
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
