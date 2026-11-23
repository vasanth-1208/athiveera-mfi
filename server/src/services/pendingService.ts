import { Loan } from '../models/Loan';
import { Installment } from '../models/Installment';
import { FollowUp } from '../models/FollowUp';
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
let lastOverdueSyncTime = 0;
const SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes throttle for write-on-read

export async function getPendingOverdueRegister(params: PendingOverdueFilter): Promise<PendingOverdueResult> {
  const { branchId, weekday, status = 'ALL', search } = params;

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  // Auto-mark past due installments as OVERDUE with 5-minute interval throttle to eliminate Atlas write-lock storms
  const nowMs = Date.now();
  if (nowMs - lastOverdueSyncTime > SYNC_INTERVAL_MS) {
    lastOverdueSyncTime = nowMs;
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
    sDate = new Date(params.startDate);
    sDate.setHours(0, 0, 0, 0);
    eDate = new Date(params.endDate);
    eDate.setHours(23, 59, 59, 999);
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
      const reg = new RegExp(String(search), 'i');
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
    SUNDAY: { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 }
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
