import { Loan } from '../models/Loan';
import { Installment } from '../models/Installment';
import { FollowUp } from '../models/FollowUp';
import { tenantContext } from '../config/tenantContext';
import '../models/Customer';
import '../models/Group';
import '../models/User';
import '../models/Branch';

export interface PendingOverdueFilter {
  branchId?: any;
  weekday?: string;
  status?: string;
  search?: string;
  startDate?: string | Date;
  endDate?: string | Date;
}

export interface PendingOverdueSummary {
  totalActualPending: number;
  totalSavings: number;
  totalBalancePending: number;
  totalCustomerKnown: number;
  totalRecords: number;
  totalOverdueCount: number;
  totalBadDebtsCount: number;
  totalBadDebtsAmount: number;
  summaryByDay: Record<string, { actualTotal: number; savingsTotal: number; balanceTotal: number; count: number }>;
}

export interface PendingOverdueResult {
  followUps: any[];
  summary: PendingOverdueSummary;
}

/**
 * Single canonical source of truth for Overdue & Bad Debts Collections.
 * Used identically by both /api/pending and /api/dashboard to guarantee
 * that metrics, cards, and priority follow-ups match across all views.
 */
const lastOverdueSyncMap = new Map<string, number>();
const SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes throttle for write-on-read

export async function getPendingOverdueRegister(params: PendingOverdueFilter): Promise<PendingOverdueResult> {
  const { branchId, weekday, status = 'ALL', search } = params;

  const todayStart = new Date(`${new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0]}T00:00:00.000Z`);

  // Auto-mark past due installments as OVERDUE per-tenant with 5-minute throttle
  const store = tenantContext.getStore();
  const tenantKey = store?.isMadathukulam ? 'MD' : (branchId ? String(branchId) : 'PL');
  const nowMs = Date.now();
  const lastSync = lastOverdueSyncMap.get(tenantKey) || 0;
  if (nowMs - lastSync > SYNC_INTERVAL_MS) {
    lastOverdueSyncMap.set(tenantKey, nowMs);
    try {
      await Installment.updateMany(
        {
          dueDate: { $lt: todayStart },
          balanceAmount: { $gt: 0 },
          status: { $nin: ['OVERDUE', 'BAD_DEBT', 'PAID', 'WAIVED', 'DISCOUNT'] }
        },
        { $set: { status: 'OVERDUE' } }
      );

      const loansWithOverdueInsts = await Installment.distinct('loanId', {
        dueDate: { $lt: todayStart },
        balanceAmount: { $gt: 0 },
        status: 'OVERDUE'
      });
      if (loansWithOverdueInsts.length > 0) {
        await Loan.updateMany(
          { _id: { $in: loansWithOverdueInsts }, status: 'ACTIVE' },
          { $set: { status: 'OVERDUE' } }
        );
      }
    } catch (e) {
      // Non-blocking write failure fallback
    }
  }

  // Build branch-scoped target filter
  const baseBranchFilter: any = {};
  if (branchId && branchId !== 'undefined' && branchId !== 'null' && branchId !== '' && branchId !== 'ALL') {
    baseBranchFilter.branchId = branchId;
  }

  // 1. Loans explicitly marked OVERDUE or BAD_DEBT
  const explicitLoans = await Loan.find({ 
    status: { $in: ['OVERDUE', 'BAD_DEBT'] }, 
    ...baseBranchFilter 
  }).select('_id').lean();
  const targetLoanIdSet = new Set<string>(explicitLoans.map(l => l._id.toString()));

  // 2. Loans having installments that are overdue or past due with positive balance, or BAD_DEBT
  const overdueInstsAll = await Installment.find({
    balanceAmount: { $gt: 0 },
    $or: [
      { status: { $in: ['OVERDUE', 'BAD_DEBT'] } },
      { dueDate: { $lt: todayStart } }
    ]
  }).select('loanId').lean();
  overdueInstsAll.forEach(i => {
    if (i.loanId) targetLoanIdSet.add(i.loanId.toString());
  });

  // 3. FollowUps marked PENDING, OVERDUE, or BAD_DEBT with positive pending balance
  const activeFollowUps = await FollowUp.find({
    status: { $in: ['PENDING', 'OVERDUE', 'PARTIAL', 'BAD_DEBT'] },
    actualPending: { $gt: 0 }
  }).select('loanId customerId').lean();
  activeFollowUps.forEach(f => {
    if (f.loanId) targetLoanIdSet.add(f.loanId.toString());
  });

  const overdueLoans = await Loan.find({
    _id: { $in: Array.from(targetLoanIdSet) },
    ...baseBranchFilter
  })
    .populate('branchId', 'name code')
    .populate('customerId', 'name phone nomineePhone mobileNumber area totalSavings')
    .populate('groupId', 'name collectionDay staffName groupCode')
    .lean();

  const activeCandidates = overdueLoans.filter(ol => ol.status !== 'CLOSED' && ol.status !== 'SETTLED' && (ol.outstandingTotal || 0) > 0);
  const candidateLoanIds = activeCandidates.map(ol => ol._id);
  const candidateCustIds = activeCandidates.map(ol => (ol.customerId as any)?._id || ol.customerId).filter(Boolean);

  // Pre-fetch FollowUps and Installments in 2 batch queries to eliminate N+1 roundtrips
  let sDate: Date | null = null;
  let eDate: Date | null = null;
  const batchInstQuery: any = {
    loanId: { $in: candidateLoanIds },
    $or: [
      { status: { $in: ['OVERDUE', 'BAD_DEBT'] } },
      { dueDate: { $lt: todayStart }, balanceAmount: { $gt: 0 } }
    ]
  };

  if (params.startDate && params.endDate) {
    const startKey = String(params.startDate).trim().slice(0, 10);
    const endKey = String(params.endDate).trim().slice(0, 10);
    sDate = /^\d{4}-\d{2}-\d{2}$/.test(startKey) ? new Date(`${startKey}T00:00:00.000Z`) : new Date(params.startDate);
    eDate = /^\d{4}-\d{2}-\d{2}$/.test(endKey) ? new Date(`${endKey}T23:59:59.999Z`) : new Date(params.endDate);
    batchInstQuery.dueDate = { $gte: sDate, $lte: eDate };
  }

  const [batchFollowUps, batchInsts] = await Promise.all([
    candidateLoanIds.length > 0 || candidateCustIds.length > 0
      ? FollowUp.find({
          $or: [
            { loanId: { $in: candidateLoanIds } },
            { customerId: { $in: candidateCustIds } }
          ]
        }).lean()
      : [],
    candidateLoanIds.length > 0
      ? Installment.find(batchInstQuery).select('loanId balanceAmount status dueDate').lean()
      : []
  ]);

  const followUpByLoanId = new Map<string, any>();
  const followUpByCustId = new Map<string, any>();
  for (const f of batchFollowUps) {
    if (f.loanId) followUpByLoanId.set(String(f.loanId), f);
    if (f.customerId) followUpByCustId.set(String(f.customerId), f);
  }

  const instsByLoanId = new Map<string, any[]>();
  for (const inst of batchInsts) {
    const k = String(inst.loanId);
    let arr = instsByLoanId.get(k);
    if (!arr) {
      arr = [];
      instsByLoanId.set(k, arr);
    }
    arr.push(inst);
  }

  const followUps: any[] = [];
  const processedLoanIds = new Set<string>();

  for (const ol of overdueLoans) {
    // Exclude closed or settled loans
    if (ol.status === 'CLOSED' || ol.status === 'SETTLED' || (ol.outstandingTotal || 0) <= 0) {
      continue;
    }

    processedLoanIds.add(ol._id.toString());
    const c: any = ol.customerId;
    const g: any = ol.groupId;
    const b: any = ol.branchId;
    const cDay = g?.collectionDay || 'TUESDAY';

    if (weekday && weekday !== 'ALL' && cDay !== weekday) continue;

    // Fast O(1) in-memory lookup instead of findOne
    const f = followUpByLoanId.get(String(ol._id)) || (c?._id ? followUpByCustId.get(String(c._id)) : null);

    const overdueInsts = instsByLoanId.get(String(ol._id)) || [];

    if (params.startDate && params.endDate && overdueInsts.length === 0) {
      continue;
    }

    let actualPending = overdueInsts.reduce((sum, i) => sum + (i.balanceAmount || 0), 0);
    let overdueWeeks = overdueInsts.length;

    if (actualPending === 0) {
      if (f?.actualPending && f.actualPending > 0) {
        actualPending = f.actualPending;
        overdueWeeks = f.overdueWeeks || 1;
      } else {
        continue;
      }
    }

    const totalSavings = (ol as any).savingsAmount || (ol as any).savingsTotal || c?.totalSavings || 0;
    const balancePending = Math.max(0, actualPending - totalSavings);

    const isBadDebt = ol.status === 'BAD_DEBT' || f?.status === 'BAD_DEBT' || overdueInsts.some(i => i.status === 'BAD_DEBT');
    const effectiveStatus = isBadDebt ? 'BAD_DEBT' : ((actualPending > 0 && f?.status === 'RESOLVED') ? 'OVERDUE' : (f?.status || 'OVERDUE'));
    const effectiveRemarks = (actualPending > 0 && f?.status === 'RESOLVED') ? '' : (f?.remarks || '');

    const item = {
      _id: f?._id || ol._id,
      loanId: ol._id,
      loanNumber: ol.loanNumber,
      branchId: b,
      customerId: c,
      customerName: c?.name || f?.customerName || 'Borrower',
      customerPhone: c?.phone || c?.mobileNumber || f?.customerPhone || '',
      nomineePhone: c?.nomineePhone || f?.nomineePhone || '',
      groupId: g?._id || ol.groupId,
      groupName: g?.name || f?.groupName || 'Group',
      collectionDay: cDay,
      actualPending,
      totalSavings,
      balancePending,
      customerKnown: f?.customerKnown || actualPending,
      overdueWeeks: overdueWeeks || f?.overdueWeeks || 1,
      staffName: ol.assignedStaffName || g?.staffName || f?.staffName || 'Staff',
      remarks: effectiveRemarks,
      status: effectiveStatus,
      history: f?.history || [],
      createdAt: f?.createdAt || ol.createdAt,
      updatedAt: f?.updatedAt || ol.updatedAt
    };

    if (status && status !== 'ALL') {
      if (status === 'BAD_DEBT' && item.status !== 'BAD_DEBT') {
        continue;
      }
      if (status === 'OVERDUE' && item.status === 'BAD_DEBT') {
        continue;
      }
    }

    if (search) {
      const escapedSearch = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const reg = new RegExp(escapedSearch, 'i');
      const match = reg.test(item.customerName) ||
                    reg.test(item.groupName) ||
                    reg.test(item.customerPhone) ||
                    reg.test(item.staffName);
      if (!match) continue;
    }

    followUps.push(item);
  }

  // Sort by status (BAD_DEBT vs OVERDUE), overdueWeeks desc, then actualPending desc
  followUps.sort((a, b) => (b.overdueWeeks - a.overdueWeeks) || (b.actualPending - a.actualPending));

  // Aggregate weekday summary
  const summaryByDay: Record<string, { actualTotal: number; savingsTotal: number; balanceTotal: number; count: number }> = {
    MONDAY: { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 },
    TUESDAY: { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 },
    WEDNESDAY: { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 },
    THURSDAY: { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 },
    FRIDAY: { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 },
    SATURDAY: { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 },
    SUNDAY: { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 },
    MONTHLY: { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 }
  };

  let totalActualPending = 0;
  let totalSavings = 0;
  let totalBalancePending = 0;
  let totalCustomerKnown = 0;
  let totalOverdueCount = 0;
  let totalBadDebtsCount = 0;
  let totalBadDebtsAmount = 0;

  followUps.forEach(f => {
    const day = (f.collectionDay || '').toUpperCase();
    if (summaryByDay[day]) {
      summaryByDay[day].actualTotal += f.actualPending;
      summaryByDay[day].savingsTotal += f.totalSavings;
      summaryByDay[day].balanceTotal += f.balancePending;
      summaryByDay[day].count += 1;
    }
    totalActualPending += f.actualPending;
    totalSavings += f.totalSavings;
    totalBalancePending += f.balancePending;
    totalCustomerKnown += f.customerKnown;

    if (f.status === 'BAD_DEBT') {
      totalBadDebtsCount += 1;
      totalBadDebtsAmount += f.actualPending;
    } else {
      totalOverdueCount += 1;
    }
  });

  return {
    followUps,
    summary: {
      totalActualPending,
      totalSavings,
      totalBalancePending,
      totalCustomerKnown,
      totalRecords: followUps.length,
      totalOverdueCount,
      totalBadDebtsCount,
      totalBadDebtsAmount,
      summaryByDay
    }
  };
}

/**
 * Lightweight overdue summary strictly for Dashboard metrics (no populate, no FollowUp row construction).
 * Matches getPendingOverdueRegister totalActualPending & totalBalancePending calculation.
 */
export async function getPendingOverdueSummary(branchId?: any): Promise<{ totalActualPending: number; totalBalancePending: number }> {
  const todayStart = new Date(`${new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0]}T00:00:00.000Z`);

  const baseBranchFilter: any = {};
  if (branchId && branchId !== 'undefined' && branchId !== 'null' && branchId !== '' && branchId !== 'ALL') {
    baseBranchFilter.branchId = branchId;
  }

  const [explicitLoans, overdueInstLoanIds, activeFollowUps] = await Promise.all([
    Loan.find({ status: { $in: ['OVERDUE', 'BAD_DEBT'] }, ...baseBranchFilter }).select('_id').lean(),
    Installment.distinct('loanId', {
      ...baseBranchFilter,
      balanceAmount: { $gt: 0 },
      $or: [
        { status: { $in: ['OVERDUE', 'BAD_DEBT'] } },
        { dueDate: { $lt: todayStart } }
      ]
    }),
    FollowUp.find({
      ...baseBranchFilter,
      status: { $in: ['PENDING', 'OVERDUE', 'PARTIAL', 'BAD_DEBT'] },
      actualPending: { $gt: 0 }
    }).select('loanId customerId actualPending').lean()
  ]);

  const targetLoanIdSet = new Set<string>(explicitLoans.map(l => String(l._id)));
  for (const lid of overdueInstLoanIds) {
    if (lid) targetLoanIdSet.add(String(lid));
  }
  for (const f of activeFollowUps) {
    if (f.loanId) targetLoanIdSet.add(String(f.loanId));
  }

  if (targetLoanIdSet.size === 0) {
    return { totalActualPending: 0, totalBalancePending: 0 };
  }

  const candidateLoans = await Loan.find({
    _id: { $in: Array.from(targetLoanIdSet) },
    ...baseBranchFilter,
    status: { $nin: ['CLOSED', 'SETTLED'] },
    outstandingTotal: { $gt: 0 }
  })
    .select('_id customerId savingsAmount savingsTotal')
    .lean();

  if (candidateLoans.length === 0) {
    return { totalActualPending: 0, totalBalancePending: 0 };
  }

  const candidateLoanIds = candidateLoans.map(l => l._id);
  const candidateCustIds = candidateLoans.map(l => l.customerId).filter(Boolean);

  const [instTotalsAgg, batchFollowUps] = await Promise.all([
    Installment.aggregate([
      {
        $match: {
          loanId: { $in: candidateLoanIds },
          $or: [
            { status: { $in: ['OVERDUE', 'BAD_DEBT'] } },
            { dueDate: { $lt: todayStart }, balanceAmount: { $gt: 0 } }
          ]
        }
      },
      {
        $group: {
          _id: '$loanId',
          actualPending: { $sum: { $ifNull: ['$balanceAmount', 0] } }
        }
      }
    ]),
    FollowUp.find({
      $or: [
        { loanId: { $in: candidateLoanIds } },
        { customerId: { $in: candidateCustIds } }
      ]
    })
      .select('loanId customerId actualPending')
      .lean()
  ]);

  const instPendingByLoan = new Map<string, number>();
  for (const row of instTotalsAgg) {
    instPendingByLoan.set(String(row._id), row.actualPending || 0);
  }

  const followUpByLoanId = new Map<string, any>();
  const followUpByCustId = new Map<string, any>();
  for (const f of batchFollowUps) {
    if (f.loanId) followUpByLoanId.set(String(f.loanId), f);
    if (f.customerId) followUpByCustId.set(String(f.customerId), f);
  }

  let totalActualPending = 0;
  let totalBalancePending = 0;

  for (const ol of candidateLoans) {
    const lid = String(ol._id);
    let actualPending = instPendingByLoan.get(lid) || 0;
    if (actualPending === 0) {
      const f = followUpByLoanId.get(lid) || (ol.customerId ? followUpByCustId.get(String(ol.customerId)) : null);
      if (f?.actualPending && f.actualPending > 0) {
        actualPending = f.actualPending;
      } else {
        continue;
      }
    }
    const totalSavings = (ol as any).savingsAmount || (ol as any).savingsTotal || 0;
    totalActualPending += actualPending;
    totalBalancePending += Math.max(0, actualPending - totalSavings);
  }

  return { totalActualPending, totalBalancePending };
}
