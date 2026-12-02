import { Router, Request, Response } from 'express';
import { Payment } from '../models/Payment';
import { Installment } from '../models/Installment';
import { Loan } from '../models/Loan';
import { Group } from '../models/Group';
import { Customer } from '../models/Customer';
import { Branch } from '../models/Branch';
import { FollowUp } from '../models/FollowUp';
import { User } from '../models/User';
import { CashTransaction } from '../models/CashTransaction';
import { recordCashbookEntry } from '../services/cashbookService';
import { getNextReceiptNumber } from '../services/receiptService';
import { invalidateLedgerCache, onLedgerCacheInvalidate } from './cashbookRoutes';
import { tenantContext, withTenant } from '../config/tenantContext';
import { attachBranchRef, findTenantForId, mapAcrossBranches, resolveScopedBranchId } from '../utils/branchScope';
import { authenticate } from '../middleware/auth';
import { assertOwnBranch, enforceBranchScope, requireRole } from '../middleware/roles';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);

const COLLECTIONS_CACHE_TTL_MS = 25 * 1000;
const collectionsSheetCache = new Map<string, { payload: any; expiresAt: number }>();

/**
 * Clear cached collection route sheets immediately on writes so updates appear without delay.
 */
export function invalidateCollectionsCache(branchId?: any) {
  if (!branchId) {
    collectionsSheetCache.clear();
    return;
  }
  const bStr = String((branchId as any)?._id || branchId);
  for (const key of collectionsSheetCache.keys()) {
    if (key.includes(`:${bStr}:`) || key.includes(':ALL:') || key.startsWith(`${bStr.toUpperCase()}:`)) {
      collectionsSheetCache.delete(key);
    }
  }
}

onLedgerCacheInvalidate((branchId) => invalidateCollectionsCache(branchId));

const getCollectionsTenantKey = (req: Request): string => {
  if (tenantContext.getStore()?.isMadathukulam) return 'MD';
  const branchHint = String(req.query.branchId || req.headers['x-branch-id'] || req.user?.branchId || '');
  return branchHint.toUpperCase() === 'MD' || branchHint === '6ae04a4dcd3e67c80b98119e' ? 'MD' : 'PL';
};

const ROUTE_LOAN_SELECT =
  '_id groupId customerId loanNumber disbursedDate outstandingTotal status collectionDay repaymentFrequency monthlyScheduleType monthlyDayOfMonth monthlyWeekOrdinal monthlyWeekday tenureWeeks nomineePhone nomineeName assignedStaffId assignedStaffName';
const ROUTE_CUSTOMER_SELECT = 'name phone customerId nomineePhone nomineeName';
const ROUTE_PAYMENT_SELECT = '_id loanId groupId amount paymentDate receiptNumber paymentMethod';
const ROUTE_INST_EXPR = {
  _id: '$_id',
  installmentNumber: '$installmentNumber',
  dueDate: '$dueDate',
  paidDate: '$paidDate',
  expectedAmount: '$expectedAmount',
  balanceAmount: '$balanceAmount',
  paidAmount: '$paidAmount',
  status: '$status',
  allocatedPrincipal: '$allocatedPrincipal',
  allocatedInterest: '$allocatedInterest',
  allocatedSavings: '$allocatedSavings'
};

async function resolveSheetStaffFilter(req: Request, queryStaffId: any) {
  const effectiveStaffId = req.user?.role === 'COLLECTION_STAFF'
    ? (req.user?.id || req.user?._id)
    : (queryStaffId && queryStaffId !== 'ALL' && queryStaffId !== 'undefined' && queryStaffId !== 'null' ? String(queryStaffId) : null);

  let staffNameRegexes: RegExp[] = [];
  let groupStaffOr: any[] | null = null;

  if (effectiveStaffId) {
    const staffUser = (req.user?.role === 'COLLECTION_STAFF' && (String(req.user?.id) === String(effectiveStaffId) || String(req.user?._id) === String(effectiveStaffId)))
      ? req.user
      : await User.findById(effectiveStaffId).select('_id username name').lean();

    if (staffUser) {
      const staffUsername = staffUser.username || '';
      const staffName = staffUser.name || '';
      const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const nameParts = staffName.split(' ').filter(Boolean);
      staffNameRegexes = [
        ...(staffUsername ? [new RegExp(`^${esc(staffUsername)}$`, 'i')] : []),
        ...(staffName ? [new RegExp(`^${esc(staffName)}$`, 'i')] : []),
        ...nameParts.map((p: string) => new RegExp(`^${esc(p)}$`, 'i'))
      ];

      const assignedLoanGroupIds = await Loan.find({
        $or: [
          { assignedStaffId: staffUser.id || staffUser._id },
          { assignedStaffName: { $in: staffNameRegexes } }
        ],
        status: { $in: ['ACTIVE', 'OVERDUE'] }
      }).distinct('groupId');

      groupStaffOr = [
        { staffId: staffUser.id || staffUser._id },
        { staffName: { $in: staffNameRegexes } },
        { _id: { $in: assignedLoanGroupIds } }
      ];
    }
  }

  return { effectiveStaffId, staffNameRegexes, groupStaffOr };
}

async function fetchInstallmentsByLoanForRoute(
  allLoanIds: any[],
  rangeStart: Date,
  rangeEnd: Date,
  todayMidnight: Date
): Promise<Map<string, any[]>> {
  const installmentsByLoan = new Map<string, any[]>();
  if (allLoanIds.length === 0) return installmentsByLoan;

  const unpaidCutoff = new Date(Math.max(rangeEnd.getTime(), todayMidnight.getTime()));

  // Let Atlas prune past PAID installments and weeks beyond the next 10 upcoming installments
  const aggResults = await Installment.aggregate([
    { $match: { loanId: { $in: allLoanIds } } },
    { $sort: { loanId: 1, installmentNumber: 1 } },
    {
      $group: {
        _id: '$loanId',
        firstInst: { $first: ROUTE_INST_EXPR },
        lastInst: { $last: ROUTE_INST_EXPR },
        relevantInsts: {
          $push: {
            $cond: [
              {
                $or: [
                  { $and: [{ $gte: ['$dueDate', rangeStart] }, { $lte: ['$dueDate', rangeEnd] }] },
                  { $and: [{ $gte: ['$paidDate', rangeStart] }, { $lte: ['$paidDate', rangeEnd] }] },
                  {
                    $and: [
                      { $ne: ['$status', 'PAID'] },
                      { $ne: ['$status', 'BAD_DEBT'] },
                      { $gt: ['$balanceAmount', 0] },
                      {
                        $or: [
                          { $lte: ['$dueDate', unpaidCutoff] },
                          { $eq: ['$status', 'OVERDUE'] }
                        ]
                      }
                    ]
                  }
                ]
              },
              ROUTE_INST_EXPR,
              '$$REMOVE'
            ]
          }
        },
        futureUnpaid: {
          $push: {
            $cond: [
              {
                $and: [
                  { $ne: ['$status', 'PAID'] },
                  { $gt: ['$balanceAmount', 0] },
                  { $ne: ['$status', 'OVERDUE'] },
                  { $ne: ['$status', 'BAD_DEBT'] },
                  { $gt: ['$dueDate', unpaidCutoff] }
                ]
              },
              ROUTE_INST_EXPR,
              '$$REMOVE'
            ]
          }
        }
      }
    },
    {
      $project: {
        firstInst: 1,
        lastInst: 1,
        relevantInsts: 1,
        futureUnpaid: { $slice: ['$futureUnpaid', 10] }
      }
    }
  ]);

  for (const row of aggResults) {
    const mergedById = new Map<string, any>();
    const addDoc = (doc: any) => {
      if (doc && doc._id) mergedById.set(String(doc._id), doc);
    };
    addDoc(row.firstInst);
    for (const inst of row.relevantInsts || []) addDoc(inst);
    for (const inst of row.futureUnpaid || []) addDoc(inst);
    addDoc(row.lastInst);

    const sorted = Array.from(mergedById.values()).sort((a, b) => a.installmentNumber - b.installmentNumber);
    installmentsByLoan.set(String(row._id), sorted);
  }

  return installmentsByLoan;
}

async function fetchRouteEntities(opts: {
  groupIds: any[];
  paymentDateFilter: any;
  rangeStart: Date;
  rangeEnd: Date;
  todayMidnight: Date;
  effectiveStaffId: any;
  staffNameRegexes: RegExp[];
}) {
  const { groupIds, paymentDateFilter, rangeStart, rangeEnd, todayMidnight, effectiveStaffId, staffNameRegexes } = opts;

  if (!groupIds || groupIds.length === 0) {
    return {
      loansByGroup: new Map<string, any[]>(),
      paymentsByGroup: new Map<string, any[]>(),
      installmentsByLoan: new Map<string, any[]>()
    };
  }

  const baseLoanAnd: any[] = [
    {
      $or: [
        { disbursedDate: { $lte: rangeEnd } },
        { disbursedDate: null }
      ]
    },
    { status: { $in: ['ACTIVE', 'OVERDUE'] } }
  ];
  if (effectiveStaffId) {
    baseLoanAnd.push({
      $or: [
        { assignedStaffId: effectiveStaffId },
        { assignedStaffName: { $in: staffNameRegexes } },
        { assignedStaffId: null }
      ]
    });
  }

  // Run Payment + active Loan queries concurrently instead of waiting sequentially
  const [allRoutePayments, activeLoans] = await Promise.all([
    Payment.find({
      groupId: { $in: groupIds },
      ...paymentDateFilter,
      isReversed: false
    })
      .select(ROUTE_PAYMENT_SELECT)
      .lean(),
    Loan.find({ groupId: { $in: groupIds }, $and: baseLoanAnd })
      .select(ROUTE_LOAN_SELECT)
      .populate('customerId', ROUTE_CUSTOMER_SELECT)
      .lean()
  ]);

  const activeLoanIdSet = new Set(activeLoans.map(l => String(l._id)));
  const missingPaidLoanIds = Array.from(
    new Set(allRoutePayments.map(p => p.loanId).filter(Boolean).map(String))
  ).filter(id => !activeLoanIdSet.has(id));

  let allLoans = activeLoans;
  if (missingPaidLoanIds.length > 0) {
    const extraPaidLoans = await Loan.find({
      _id: { $in: missingPaidLoanIds },
      groupId: { $in: groupIds },
      status: { $ne: 'BAD_DEBT' }
    })
      .select(ROUTE_LOAN_SELECT)
      .populate('customerId', ROUTE_CUSTOMER_SELECT)
      .lean();
    allLoans = [...activeLoans, ...extraPaidLoans];
  }

  const allLoanIds = allLoans.map(l => l._id);
  const installmentsByLoan = await fetchInstallmentsByLoanForRoute(allLoanIds, rangeStart, rangeEnd, todayMidnight);

  const loansByGroup = new Map<string, any[]>();
  allLoans.forEach(l => {
    const gid = String(l.groupId);
    if (!loansByGroup.has(gid)) loansByGroup.set(gid, []);
    loansByGroup.get(gid)!.push(l);
  });

  const paymentsByGroup = new Map<string, any[]>();
  allRoutePayments.forEach(p => {
    const gid = String(p.groupId);
    if (!paymentsByGroup.has(gid)) paymentsByGroup.set(gid, []);
    paymentsByGroup.get(gid)!.push(p);
  });

  return { loansByGroup, paymentsByGroup, installmentsByLoan };
}

/**
 * Calculates the exact target date for a given collection weekday in the current operational week.
 * Assumes Monday-to-Sunday operational week cycle.
 */
export function getRouteDateForWeekday(weekday: string, refDate: Date = new Date()): { targetDate: Date; startOfDay: Date; endOfDay: Date } {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(refDate.getTime() + istOffsetMs);

  const dayOfWeek = istDate.getUTCDay(); // 0=Sun, 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;

  const mondayYear = istDate.getUTCFullYear();
  const mondayMonth = istDate.getUTCMonth();
  const mondayDay = istDate.getUTCDate() + diffToMonday;

  const dayOffsets: Record<string, number> = {
    MONDAY: 0,
    TUESDAY: 1,
    WEDNESDAY: 2,
    THURSDAY: 3,
    FRIDAY: 4,
    SATURDAY: 5,
    SUNDAY: 6
  };

  const offset = dayOffsets[weekday.toUpperCase()] ?? 0;

  if (weekday.toUpperCase() === 'MONTHLY') {
    const y = istDate.getUTCFullYear();
    const m = istDate.getUTCMonth();
    const d = istDate.getUTCDate();
    return {
      targetDate: new Date(Date.UTC(y, m, d, 12, 0, 0)),
      startOfDay: new Date(Date.UTC(y, m, d, 0, 0, 0, 0)),
      endOfDay: new Date(Date.UTC(y, m, d, 23, 59, 59, 999))
    };
  }

  const targetDate = new Date(Date.UTC(mondayYear, mondayMonth, mondayDay + offset, 12, 0, 0));
  const startOfDay = new Date(Date.UTC(mondayYear, mondayMonth, mondayDay + offset, 0, 0, 0, 0));
  const endOfDay = new Date(Date.UTC(mondayYear, mondayMonth, mondayDay + offset, 23, 59, 59, 999));

  return { targetDate, startOfDay, endOfDay };
}

/**
 * Checks whether a Monthly-frequency group or loan is scheduled to collect on a given calendar targetDate.
 * Supports DATE_OF_MONTH (e.g. 4th, 5th — capped at last day of shorter months) and
 * DAY_OF_WEEK_PATTERN (e.g. 2nd Thursday, 2nd Tuesday — strict ordinal weekday matching).
 */
function doesMonthlyScheduleMatchDate(grp: any, grpLoans: any[], targetDate: Date): boolean {
  const ref = (grp && grp.collectionDay === 'MONTHLY' && grp.monthlyScheduleType)
    ? grp
    : (grpLoans.find((l: any) => (l.repaymentFrequency === 'MONTHLY' || l.collectionDay === 'MONTHLY') && l.monthlyScheduleType) || grp);
  if (!ref) return false;
  const schedType = ref.monthlyScheduleType;
  if (schedType === 'DATE_OF_MONTH') {
    const dom = Number(ref.monthlyDayOfMonth || 5);
    const daysInMonth = new Date(Date.UTC(targetDate.getUTCFullYear(), targetDate.getUTCMonth() + 1, 0)).getUTCDate();
    return targetDate.getUTCDate() === Math.min(dom, daysInMonth);
  }
  if (schedType === 'DAY_OF_WEEK_PATTERN') {
    const dayNames = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
    const targetWeekday = dayNames[targetDate.getUTCDay()];
    const targetOrdinal = Math.ceil(targetDate.getUTCDate() / 7);
    const reqWeekday = String(ref.monthlyWeekday || '').toUpperCase();
    const reqOrdinal = Number(ref.monthlyWeekOrdinal || 2);
    return targetWeekday === reqWeekday && targetOrdinal === reqOrdinal;
  }
  return false;
}

function buildRouteMemberRows(
  loans: any[],
  routePayments: any[],
  installmentsByLoan: Map<string, any[]>,
  startOfDay: Date,
  endOfDay: Date,
  todayMidnight: Date,
  collectionDay?: string
) {
  let groupExpected = 0;
  let groupOutstanding = 0;
  let groupRemaining = 0;
  const memberRows: any[] = [];

  for (const l of loans) {
    if (l.status === 'BAD_DEBT') continue;
    const loanPayments = routePayments.filter(p => String(p.loanId) === String(l._id));
    const paidOnRouteDate = loanPayments.reduce((sum, p) => sum + (p.amount || 0), 0);
    const lastPayment = loanPayments.length > 0 ? loanPayments[loanPayments.length - 1] : null;

    // Rule: If viewing date is strictly before the loan disbursement date and no payments occurred on this date, this loan did not exist yet!
    const loanDisbursedTime = l.disbursedDate ? new Date(l.disbursedDate).getTime() : 0;
    if (loanDisbursedTime > endOfDay.getTime() && paidOnRouteDate <= 0) {
      continue;
    }

    const outTotal = l.outstandingTotal || 0;
    groupOutstanding += outTotal;

    const loanInsts = (installmentsByLoan.get(String(l._id)) || []).slice().sort((a, b) => a.installmentNumber - b.installmentNumber);

    // 1. Regular contractual weekly installment amount for this route week
    const scheduledThisWeek = loanInsts.find(i => {
      const d = new Date(i.dueDate).getTime();
      return d >= startOfDay.getTime() && d <= endOfDay.getTime();
    });
    const regularWeeklyAmount = scheduledThisWeek?.expectedAmount || loanInsts.find(i => i.balanceAmount > 0)?.expectedAmount || loanInsts[0]?.expectedAmount || 0;

    const isBadDebt = l.status === 'BAD_DEBT' || loanInsts.some(i => i.status === 'BAD_DEBT');
    const isLoanClosedOrSettled = (l.status === 'CLOSED' || l.status === 'SETTLED' || outTotal <= 0);

    // Route Expected Due represents this week's scheduled amount to be collected
    if (isLoanClosedOrSettled) {
      if (paidOnRouteDate > 0) {
        groupExpected += paidOnRouteDate;
      }
    } else {
      groupExpected += (regularWeeklyAmount || paidOnRouteDate);
    }

    // 2. Unpaid installments in strict chronological FIFO order
    const unpaidInsts = loanInsts.filter(i => i.status !== 'PAID' && (i.balanceAmount > 0));
    const nextUnpaidInst = unpaidInsts[0];

    let instToDisplay = nextUnpaidInst;
    let isPaidToday = false;
    let expAmt = 0;
    let remainingThisWeek = 0;
    let instStatus: string = 'PENDING';
    let overdueWeeks = 0;
    let totalDueUpToToday = 0;

    if (paidOnRouteDate > 0) {
      // Payments were recorded on this route date
      const duesUpToThisWeekRemaining = unpaidInsts.filter(i => new Date(i.dueDate).getTime() <= endOfDay.getTime());
      if (isLoanClosedOrSettled || duesUpToThisWeekRemaining.length === 0) {
        isPaidToday = true;
        instStatus = 'PAID';
        const paidThisWeekScheduled = scheduledThisWeek && (scheduledThisWeek.status === 'PAID' || (scheduledThisWeek.paidDate && new Date(scheduledThisWeek.paidDate).getTime() >= startOfDay.getTime() && new Date(scheduledThisWeek.paidDate).getTime() <= endOfDay.getTime())) ? scheduledThisWeek : null;
        const paidTodayInst = loanInsts.filter(i => i.paidDate && new Date(i.paidDate).getTime() >= startOfDay.getTime() && new Date(i.paidDate).getTime() <= endOfDay.getTime()).pop();
        instToDisplay = paidThisWeekScheduled || scheduledThisWeek || paidTodayInst || loanInsts[loanInsts.length - 1];
        expAmt = 0;
        remainingThisWeek = 0;
        overdueWeeks = 0;
      } else {
        // Borrower paid partially or still has remaining overdue/scheduled weeks up to today
        isPaidToday = false;
        instToDisplay = duesUpToThisWeekRemaining[0];

        // Recalculate past due weeks among remaining unpaid installments
        const pastDueRemaining = duesUpToThisWeekRemaining.filter(i => new Date(i.dueDate).getTime() < todayMidnight.getTime() || i.status === 'OVERDUE');
        overdueWeeks = pastDueRemaining.length;

        if (overdueWeeks > 0) {
          instStatus = 'OVERDUE';
        } else if (instToDisplay.status === 'PARTIAL') {
          instStatus = 'PARTIAL';
        } else {
          instStatus = 'PENDING';
        }

        expAmt = instToDisplay.balanceAmount || regularWeeklyAmount;
        remainingThisWeek = expAmt;
      }
    } else if (isLoanClosedOrSettled) {
      const lastPaidInst = loanInsts.length > 0 ? loanInsts[loanInsts.length - 1] : null;
      instToDisplay = lastPaidInst;
      instStatus = 'PAID';
      isPaidToday = false;
      expAmt = 0;
      remainingThisWeek = 0;
      overdueWeeks = 0;
    } else if (isBadDebt) {
      instToDisplay = nextUnpaidInst || loanInsts[loanInsts.length - 1];
      instStatus = 'BAD_DEBT';
      if (paidOnRouteDate > 0) {
        isPaidToday = paidOnRouteDate >= regularWeeklyAmount;
        remainingThisWeek = Math.max(0, regularWeeklyAmount - paidOnRouteDate);
        expAmt = remainingThisWeek;
      } else {
        isPaidToday = false;
        expAmt = regularWeeklyAmount;
        remainingThisWeek = regularWeeklyAmount;
      }
      overdueWeeks = 0;
    } else {
      if (!nextUnpaidInst) {
        // All installments cleared up to date
        instStatus = 'PAID';
        instToDisplay = loanInsts[loanInsts.length - 1];
        expAmt = 0;
        remainingThisWeek = 0;
        overdueWeeks = 0;
      } else {
        instToDisplay = nextUnpaidInst;
        // This week's expected amount to be collected
        expAmt = regularWeeklyAmount;
        remainingThisWeek = regularWeeklyAmount;

        // Total dues up to this week (FIFO cumulative dues for presets/balance)
        const duesUpToThisWeek = unpaidInsts.filter(i => new Date(i.dueDate).getTime() <= endOfDay.getTime());
        totalDueUpToToday = duesUpToThisWeek.reduce((sum, i) => sum + i.balanceAmount, 0);
        if (totalDueUpToToday === 0) {
          totalDueUpToToday = nextUnpaidInst.balanceAmount;
        }

        // Count overdue weeks (due before todayMidnight)
        const pastDueInsts = unpaidInsts.filter(i => new Date(i.dueDate).getTime() < todayMidnight.getTime() || i.status === 'OVERDUE');
        overdueWeeks = pastDueInsts.length;

        if (overdueWeeks > 0 || l.status === 'OVERDUE') {
          instStatus = 'OVERDUE';
        } else if (nextUnpaidInst.status === 'PARTIAL') {
          instStatus = 'PARTIAL';
        } else {
          instStatus = 'PENDING';
        }
      }
    }

    groupRemaining += remainingThisWeek;

    memberRows.push({
      loanId: l._id,
      loanNumber: l.loanNumber,
      customer: l.customerId,
      installmentNumber: instToDisplay?.installmentNumber || null,
      installmentId: instToDisplay?._id || null,
      dueDate: instToDisplay?.dueDate || null,
      paidDate: instToDisplay?.paidDate || null,
      installmentStatus: instStatus,
      isBadDebt,
      overdueWeeks,
      collectionDay: collectionDay || l.collectionDay,
      isPaidToday,
      installmentExpected: regularWeeklyAmount,
      installmentPaid: instToDisplay?.paidAmount || (isPaidToday ? regularWeeklyAmount : 0),
      allocatedPrincipal: instToDisplay?.allocatedPrincipal || 0,
      allocatedInterest: instToDisplay?.allocatedInterest || 0,
      allocatedSavings: instToDisplay?.allocatedSavings || 0,
      expectedAmount: expAmt,
      totalOverdueDue: Math.min(outTotal, totalDueUpToToday || expAmt),
      todayPaid: paidOnRouteDate > 0 ? paidOnRouteDate : (isPaidToday ? regularWeeklyAmount : 0),
      outstandingTotal: outTotal,
      tenureWeeks: l.tenureWeeks,
      nomineePhone: l.nomineePhone || (l.customerId as any)?.nomineePhone || '',
      nomineeName: l.nomineeName || (l.customerId as any)?.nomineeName || '',
      lastPaymentId: lastPayment?._id || null,
      lastReceiptNumber: lastPayment?.receiptNumber || '',
      lastPaymentAmount: lastPayment?.amount || 0,
      lastPaymentDate: lastPayment?.paymentDate || null,
      lastPaymentMethod: lastPayment?.paymentMethod || '',
      upcomingInstallments: unpaidInsts.slice(0, 10).map(i => ({
        _id: i._id,
        installmentNumber: i.installmentNumber,
        dueDate: i.dueDate,
        expectedAmount: i.expectedAmount,
        balanceAmount: i.balanceAmount,
        allocatedPrincipal: i.allocatedPrincipal || 0,
        allocatedInterest: i.allocatedInterest || 0,
        allocatedSavings: i.allocatedSavings || 0
      }))
    });
  }

  // Ensure Bad Debts are shown at the very last place of each group's member list
  memberRows.sort((a, b) => {
    const aBad = (a.installmentStatus === 'BAD_DEBT' || a.isBadDebt) ? 1 : 0;
    const bBad = (b.installmentStatus === 'BAD_DEBT' || b.isBadDebt) ? 1 : 0;
    if (aBad !== bBad) return aBad - bBad;
    return 0;
  });

  return {
    groupExpected,
    groupOutstanding,
    groupRemaining,
    memberRows
  };
}

// Active Collection Staff list for route filtering
router.get('/staff-list', async (req: Request, res: Response) => {
  try {
    const branchFilter: any = {};
    if (req.user?.role !== 'MAIN_ADMIN' && req.user?.role !== 'BRANCH_ADMIN') {
      branchFilter.branchId = req.user?.branchId;
    } else if (req.query.branchId && req.query.branchId !== 'undefined' && req.query.branchId !== 'null' && req.query.branchId !== 'ALL') {
      branchFilter.branchId = req.query.branchId;
    }

    const staff = await User.find({ ...branchFilter, role: 'COLLECTION_STAFF', active: true })
      .select('_id name username role branchId phone')
      .sort({ name: 1 })
      .lean();

    res.json({ success: true, staff });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Daily route collection sheet
router.get('/daily-sheet', async (req: Request, res: Response) => {
  try {
    const { weekday = 'MONDAY', branchId, staffId: queryStaffId, date: customDateStr } = req.query;
    const weekdayStr = String(weekday).toUpperCase();
    const targetBranchId = resolveScopedBranchId(req, branchId);

    let refDate = new Date();
    if (customDateStr && typeof customDateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(customDateStr)) {
      const parts = customDateStr.split('-');
      refDate = new Date(Date.UTC(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10), 12, 0, 0));
    }

    const { targetDate, startOfDay, endOfDay } = getRouteDateForWeekday(weekdayStr, refDate);
    const targetDateKey = targetDate.toISOString().split('T')[0];
    const refDateKey = refDate.toISOString().split('T')[0];
    const scopeKey = targetBranchId ? `${getCollectionsTenantKey(req)}:daily:${targetBranchId}` : 'ALL:daily:ALL';
    const effectiveStaffCacheKey = req.user?.role === 'COLLECTION_STAFF'
      ? String(req.user?.id || req.user?._id || 'STAFF')
      : String(queryStaffId || 'ALL');
    const cacheKey = `${scopeKey}:${weekdayStr}:${effectiveStaffCacheKey}:${targetDateKey}:${refDateKey}`;

    const forceRefresh = req.headers['x-force-refresh'] === '1';
    const cached = forceRefresh ? undefined : collectionsSheetCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.payload);
      return;
    }

    const targetDayStart = new Date(refDate);
    targetDayStart.setUTCHours(0, 0, 0, 0);
    const targetDayEnd = new Date(refDate);
    targetDayEnd.setUTCHours(23, 59, 59, 999);

    const rangeStart = new Date(Math.min(startOfDay.getTime(), targetDayStart.getTime()));
    const rangeEnd = new Date(Math.max(endOfDay.getTime(), targetDayEnd.getTime()));
    const todayMidnight = new Date(`${new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0]}T00:00:00.000Z`);

    const perBranchGroupSummaries = await mapAcrossBranches(targetBranchId, async (branch) => {
      const { effectiveStaffId, staffNameRegexes, groupStaffOr } = await resolveSheetStaffFilter(req, queryStaffId);
      const isMonthlyRoute = weekdayStr === 'MONTHLY';
      const query: any = {
        collectionDay: isMonthlyRoute ? 'MONTHLY' : { $in: [weekdayStr, 'MONTHLY'] }
      };
      if (branch._id) query.branchId = branch._id;
      if (groupStaffOr) query.$or = groupStaffOr;

      const groups = await Group.find(query)
        .select('groupCode name branchId headName headPhone collectionDay monthlyScheduleType monthlyDayOfMonth monthlyWeekOrdinal monthlyWeekday area staffName staffId cycle status totalMembers')
        .sort({ groupCode: 1 })
        .lean();
      if (groups.length === 0) return [];

      const groupIds = groups.map(g => g._id);
      const { loansByGroup, paymentsByGroup, installmentsByLoan } = await fetchRouteEntities({
        groupIds,
        paymentDateFilter: {
          $or: [
            { paymentDate: { $gte: startOfDay, $lte: endOfDay } },
            { paymentDate: { $gte: targetDayStart, $lte: targetDayEnd } }
          ]
        },
        rangeStart,
        rangeEnd,
        todayMidnight,
        effectiveStaffId,
        staffNameRegexes
      });

      const summaries: any[] = [];
      for (const grp of groups) {
        const grpLoans = loansByGroup.get(String(grp._id)) || [];
        const grpPayments = paymentsByGroup.get(String(grp._id)) || [];
        if (!isMonthlyRoute && grp.collectionDay === 'MONTHLY') {
          if (!doesMonthlyScheduleMatchDate(grp, grpLoans, targetDate) && grpPayments.length === 0) {
            continue;
          }
        }
        if (req.user?.role === 'COLLECTION_STAFF' && grpLoans.length === 0) {
          continue;
        }

        const groupCollected = grpPayments.reduce((sum, p) => sum + (p.amount || 0), 0);

        const { groupExpected, groupOutstanding, groupRemaining, memberRows } = buildRouteMemberRows(
          grpLoans,
          grpPayments,
          installmentsByLoan,
          startOfDay,
          endOfDay,
          todayMidnight,
          grp.collectionDay
        );

        if (memberRows.length === 0 && groupCollected === 0) {
          continue;
        }

        summaries.push({
          group: attachBranchRef(grp, branch),
          expectedTotal: groupExpected,
          collectedToday: groupCollected,
          remainingDue: groupRemaining,
          outstandingTotal: groupOutstanding,
          members: memberRows
        });
      }
      return summaries;
    });

    const groupSummaries = perBranchGroupSummaries
      .flat()
      .sort((a: any, b: any) => (Number(a.group?.groupCode || 0) - Number(b.group?.groupCode || 0)));

    const payload = {
      success: true,
      weekday: weekdayStr,
      targetDate: targetDateKey,
      groups: groupSummaries
    };
    collectionsSheetCache.set(cacheKey, { payload, expiresAt: Date.now() + COLLECTIONS_CACHE_TTL_MS });
    res.json(payload);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Weekly consolidated route collection sheet (Manager & Admin)
router.get('/weekly-sheet', async (req: Request, res: Response) => {
  try {
    const { branchId, staffId: queryStaffId, date: customDateStr } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);

    let refDate = new Date();
    if (customDateStr && typeof customDateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(customDateStr)) {
      const parts = customDateStr.split('-');
      refDate = new Date(Date.UTC(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10), 12, 0, 0));
    }

    const { startOfDay: weekStart } = getRouteDateForWeekday('MONDAY', refDate);
    const { endOfDay: weekEnd } = getRouteDateForWeekday('SUNDAY', refDate);
    const weekStartKey = weekStart.toISOString().split('T')[0];

    const scopeKey = targetBranchId ? `${getCollectionsTenantKey(req)}:weekly:${targetBranchId}` : 'ALL:weekly:ALL';
    const effectiveStaffCacheKey = req.user?.role === 'COLLECTION_STAFF'
      ? String(req.user?.id || req.user?._id || 'STAFF')
      : String(queryStaffId || 'ALL');
    const cacheKey = `${scopeKey}:${effectiveStaffCacheKey}:${weekStartKey}`;

    const forceRefresh = req.headers['x-force-refresh'] === '1';
    const cached = forceRefresh ? undefined : collectionsSheetCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.payload);
      return;
    }

    const weekdays = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
    const todayMidnight = new Date(`${new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0]}T00:00:00.000Z`);

    const perBranchWeekly = await mapAcrossBranches(targetBranchId, async (branch) => {
      const { effectiveStaffId, staffNameRegexes, groupStaffOr } = await resolveSheetStaffFilter(req, queryStaffId);
      const baseQuery: any = {};
      if (branch._id) baseQuery.branchId = branch._id;
      if (groupStaffOr) baseQuery.$or = groupStaffOr;

      const groups = await Group.find({ ...baseQuery, collectionDay: { $in: [...weekdays, 'MONTHLY'] } })
        .select('groupCode name branchId headName headPhone collectionDay monthlyScheduleType monthlyDayOfMonth monthlyWeekOrdinal monthlyWeekday area staffName staffId cycle status totalMembers')
        .sort({ groupCode: 1 })
        .lean();
      const groupIds = groups.map(g => g._id);

      const { loansByGroup, paymentsByGroup, installmentsByLoan } = await fetchRouteEntities({
        groupIds,
        paymentDateFilter: { paymentDate: { $gte: weekStart, $lte: weekEnd } },
        rangeStart: weekStart,
        rangeEnd: weekEnd,
        todayMidnight,
        effectiveStaffId,
        staffNameRegexes
      });

      const daysData: Record<string, any> = {};
      const allGroupsList: any[] = [];
      let weeklyExpected = 0;
      let weeklyCollected = 0;
      let weeklyRemaining = 0;
      let weeklyOutstanding = 0;
      let totalMembers = 0;

      for (const day of weekdays) {
        const { targetDate: dayTargetDate, startOfDay, endOfDay } = getRouteDateForWeekday(day, refDate);
        const dayGroups = groups.filter(g => {
          if (g.collectionDay === day) return true;
          if (g.collectionDay === 'MONTHLY') {
            const grpLoans = loansByGroup.get(String(g._id)) || [];
            const grpAllPay = paymentsByGroup.get(String(g._id)) || [];
            const hasPay = grpAllPay.some(p => {
              const t = new Date(p.paymentDate).getTime();
              return t >= startOfDay.getTime() && t <= endOfDay.getTime();
            });
            return hasPay || doesMonthlyScheduleMatchDate(g, grpLoans, dayTargetDate);
          }
          return false;
        });
        const dayGroupSummaries: any[] = [];
        let dayExpected = 0;
        let dayCollected = 0;
        let dayRemaining = 0;
        let dayMembers = 0;

        for (const grp of dayGroups) {
          const grpLoans = loansByGroup.get(String(grp._id)) || [];
          if (req.user?.role === 'COLLECTION_STAFF' && grpLoans.length === 0) {
            continue;
          }

          const grpAllPayments = paymentsByGroup.get(String(grp._id)) || [];
          const dayPayments = grpAllPayments.filter(p => {
            const t = new Date(p.paymentDate).getTime();
            return t >= startOfDay.getTime() && t <= endOfDay.getTime();
          });
          const grpColl = dayPayments.reduce((sum, p) => sum + (p.amount || 0), 0);

          const { groupExpected, groupOutstanding, groupRemaining, memberRows } = buildRouteMemberRows(
            grpLoans,
            dayPayments,
            installmentsByLoan,
            startOfDay,
            endOfDay,
            todayMidnight,
            day
          );

          if (memberRows.length === 0 && grpColl === 0) {
            continue;
          }

          const summaryItem = {
            group: attachBranchRef(grp, branch),
            collectionDay: day,
            expectedTotal: groupExpected,
            collectedToday: grpColl,
            remainingDue: groupRemaining,
            outstandingTotal: groupOutstanding,
            members: memberRows
          };

          dayGroupSummaries.push(summaryItem);
          allGroupsList.push(summaryItem);

          dayExpected += groupExpected;
          dayCollected += grpColl;
          dayRemaining += groupRemaining;
          dayMembers += memberRows.length;
          weeklyOutstanding += groupOutstanding;
        }

        weeklyExpected += dayExpected;
        weeklyCollected += dayCollected;
        weeklyRemaining += dayRemaining;
        totalMembers += dayMembers;

        daysData[day] = {
          expected: dayExpected,
          collected: dayCollected,
          remaining: dayRemaining,
          groupsCount: dayGroups.length,
          membersCount: dayMembers,
          groups: dayGroupSummaries
        };
      }

      return {
        weeklyExpected,
        weeklyCollected,
        weeklyRemaining,
        weeklyOutstanding,
        totalMembers,
        daysData,
        allGroupsList
      };
    });

    const days: Record<string, any> = {};
    for (const day of weekdays) {
      const dayGroups = perBranchWeekly
        .flatMap(b => b.daysData[day]?.groups || [])
        .sort((a: any, b: any) => (Number(a.group?.groupCode || 0) - Number(b.group?.groupCode || 0)));
      days[day] = {
        expected: perBranchWeekly.reduce((s, b) => s + (b.daysData[day]?.expected || 0), 0),
        collected: perBranchWeekly.reduce((s, b) => s + (b.daysData[day]?.collected || 0), 0),
        remaining: perBranchWeekly.reduce((s, b) => s + (b.daysData[day]?.remaining || 0), 0),
        groupsCount: perBranchWeekly.reduce((s, b) => s + (b.daysData[day]?.groupsCount || 0), 0),
        membersCount: perBranchWeekly.reduce((s, b) => s + (b.daysData[day]?.membersCount || 0), 0),
        groups: dayGroups
      };
    }

    const allGroupsList = perBranchWeekly
      .flatMap(b => b.allGroupsList)
      .sort((a: any, b: any) => (Number(a.group?.groupCode || 0) - Number(b.group?.groupCode || 0)));

    const payload = {
      success: true,
      weeklySummary: {
        weeklyExpected: perBranchWeekly.reduce((s, b) => s + b.weeklyExpected, 0),
        weeklyCollected: perBranchWeekly.reduce((s, b) => s + b.weeklyCollected, 0),
        weeklyRemaining: perBranchWeekly.reduce((s, b) => s + b.weeklyRemaining, 0),
        weeklyOutstanding: perBranchWeekly.reduce((s, b) => s + b.weeklyOutstanding, 0),
        totalGroups: allGroupsList.length,
        totalMembers: perBranchWeekly.reduce((s, b) => s + b.totalMembers, 0)
      },
      days,
      groups: allGroupsList
    };
    collectionsSheetCache.set(cacheKey, { payload, expiresAt: Date.now() + COLLECTIONS_CACHE_TTL_MS });
    res.json(payload);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Staff-wise Collections breakdown (Manager & Admin)
router.get('/staff-summary', async (req: Request, res: Response) => {
  try {
    const { branchId, weekday } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);

    const dayNamesIst = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
    const istTodayWeekday = dayNamesIst[new Date(Date.now() + 5.5 * 3600 * 1000).getUTCDay()];
    const targetDay = (weekday && weekday !== 'WEEKLY' && weekday !== 'ALL') ? String(weekday).toUpperCase() : istTodayWeekday;
    const { targetDate, startOfDay, endOfDay } = getRouteDateForWeekday(targetDay);

    const groupDayFilter: any = {};
    if (weekday && weekday !== 'WEEKLY' && weekday !== 'ALL') {
      const up = String(weekday).toUpperCase();
      groupDayFilter.collectionDay = up === 'MONTHLY' ? 'MONTHLY' : { $in: [up, 'MONTHLY'] };
    }

    const perBranchStaff = await mapAcrossBranches(targetBranchId, async (branch) => {
      const branchFilter: any = branch._id ? { branchId: branch._id } : {};
      const staffList = await User.find({ ...branchFilter, active: true }).select('-passwordHash').sort({ role: 1, name: 1 });

      const rawBranchGroups = await Group.find({
        ...branchFilter,
        ...groupDayFilter
      }).sort({ collectionDay: 1, groupCode: 1 }).lean();

      const allBranchGroups = (weekday && weekday !== 'WEEKLY' && weekday !== 'ALL' && String(weekday).toUpperCase() !== 'MONTHLY')
        ? rawBranchGroups.filter(g => g.collectionDay !== 'MONTHLY' || doesMonthlyScheduleMatchDate(g, [], targetDate))
        : rawBranchGroups;

      const allBranchGroupIds = allBranchGroups.map(g => g._id);

      const [allBranchLoans, allTodayPayments] = allBranchGroupIds.length > 0
        ? await Promise.all([
            Loan.find({
              groupId: { $in: allBranchGroupIds },
              status: { $in: ['ACTIVE', 'OVERDUE'] }
            }).lean(),
            Payment.find({
              groupId: { $in: allBranchGroupIds },
              paymentDate: { $gte: startOfDay, $lte: endOfDay },
              isReversed: false
            }).lean()
          ])
        : [[], []];

      const allBranchLoanIds = allBranchLoans.map(l => l._id);
      const allActiveInsts = allBranchLoanIds.length > 0
        ? await Installment.find({
            loanId: { $in: allBranchLoanIds },
            status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] }
          }).sort({ installmentNumber: 1 }).lean()
        : [];

      const loansByGroupId = new Map<string, any[]>();
      allBranchLoans.forEach(l => {
        const gid = String(l.groupId);
        if (!loansByGroupId.has(gid)) loansByGroupId.set(gid, []);
        loansByGroupId.get(gid)!.push(l);
      });

      const paymentsByGroupId = new Map<string, any[]>();
      allTodayPayments.forEach(p => {
        const gid = String(p.groupId);
        if (!paymentsByGroupId.has(gid)) paymentsByGroupId.set(gid, []);
        paymentsByGroupId.get(gid)!.push(p);
      });

      const nextInstByLoanId = new Map<string, any>();
      allActiveInsts.forEach(i => {
        const lid = String(i.loanId);
        if (!nextInstByLoanId.has(lid)) {
          nextInstByLoanId.set(lid, i);
        }
      });

      const summaries: any[] = [];
      for (const staff of staffList) {
        const staffIdStr = String(staff._id);
        const staffUsername = (staff.username || '').toLowerCase();
        const staffName = (staff.name || '').toLowerCase();
        const nameParts = staffName.split(' ').filter(Boolean);

        const matchesStaff = (nameToCheck: string) => {
          if (!nameToCheck) return false;
          const low = nameToCheck.toLowerCase().trim();
          return low === staffUsername || low === staffName || nameParts.some(p => low.includes(p));
        };

        const staffGroups = allBranchGroups.filter(grp => {
          if (grp.staffId && String(grp.staffId) === staffIdStr) return true;
          if (grp.staffName && matchesStaff(grp.staffName)) return true;
          const grpLoans = loansByGroupId.get(String(grp._id)) || [];
          return grpLoans.some(l => (l.assignedStaffId && String(l.assignedStaffId) === staffIdStr) || (l.assignedStaffName && matchesStaff(l.assignedStaffName)));
        });

        let staffExpected = 0;
        let staffCollected = 0;
        let staffTotalBorrowers = 0;
        let staffTotalOutstanding = 0;
        const groupBreakdowns = [];

        for (const grp of staffGroups) {
          const loans = loansByGroupId.get(String(grp._id)) || [];
          const todayGrpPayments = paymentsByGroupId.get(String(grp._id)) || [];
          const grpColl = todayGrpPayments.reduce((sum, p) => sum + (p.amount || 0), 0);

          let grpExp = 0;
          let grpOut = 0;

          for (const l of loans) {
            const nextInst = nextInstByLoanId.get(String(l._id));
            grpExp += nextInst ? nextInst.balanceAmount : 0;
            grpOut += (l.outstandingTotal || 0);
          }

          staffExpected += grpExp;
          staffCollected += grpColl;
          staffTotalBorrowers += loans.length;
          staffTotalOutstanding += grpOut;

          groupBreakdowns.push({
            groupId: grp._id,
            groupCode: grp.groupCode,
            groupName: grp.name,
            collectionDay: grp.collectionDay,
            area: grp.area,
            borrowersCount: loans.length,
            expectedAmount: grpExp,
            collectedToday: grpColl,
            remainingDue: Math.max(0, grpExp - grpColl)
          });
        }

        summaries.push({
          staffId: staff._id,
          name: staff.name,
          username: staff.username,
          role: staff.role,
          phone: staff.phone || '',
          totalGroups: staffGroups.length,
          totalBorrowers: staffTotalBorrowers,
          expectedAmount: staffExpected,
          collectedToday: staffCollected,
          shortfall: Math.max(0, staffExpected - staffCollected),
          outstandingTotal: staffTotalOutstanding,
          efficiencyPercent: staffExpected > 0 ? Math.round((staffCollected / staffExpected) * 100) : (staffCollected > 0 ? 100 : 0),
          groups: groupBreakdowns
        });
      }
      return summaries;
    });

    const staffMap = new Map<string, any>();
    for (const s of perBranchStaff.flat()) {
      const k = String(s.staffId);
      const existing = staffMap.get(k);
      if (!existing) {
        staffMap.set(k, { ...s, groups: [...s.groups] });
      } else {
        existing.totalGroups += s.totalGroups;
        existing.totalBorrowers += s.totalBorrowers;
        existing.expectedAmount += s.expectedAmount;
        existing.collectedToday += s.collectedToday;
        existing.shortfall = Math.max(0, existing.expectedAmount - existing.collectedToday);
        existing.outstandingTotal += s.outstandingTotal;
        existing.efficiencyPercent = existing.expectedAmount > 0 ? Math.round((existing.collectedToday / existing.expectedAmount) * 100) : (existing.collectedToday > 0 ? 100 : 0);
        existing.groups.push(...s.groups);
      }
    }

    const staffSummaries = Array.from(staffMap.values());
    const totalExpected = staffSummaries.reduce((sum, s) => sum + s.expectedAmount, 0);
    const totalCollected = staffSummaries.reduce((sum, s) => sum + s.collectedToday, 0);

    res.json({
      success: true,
      staffSummaries,
      totals: {
        totalExpected,
        totalCollected,
        totalShortfall: Math.max(0, totalExpected - totalCollected),
        efficiencyPercent: totalExpected > 0 ? Math.round((totalCollected / totalExpected) * 100) : 0
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

interface SingleCollectionInput {
  loanId: string;
  amount: any;
  paymentMethod?: string;
  referenceNo?: string;
  remarks?: string;
  collectionDate?: string;
  installmentId?: string;
  clientMutationId?: string;
  actionType?: 'COLLECT' | 'ADVANCE';
  expectedInstallmentBalance?: number;
  forceApplyNextInstallment?: boolean;
  checkConflicts?: boolean;
  user: any;
}

interface SingleCollectionResult {
  status: 'SYNCED' | 'ALREADY_SYNCED' | 'CONFLICT' | 'FAILED';
  payment?: any;
  updatedLoan?: {
    outstandingTotal: number;
    totalPaid: number;
    status: string;
  };
  conflictReason?: string;
  message?: string;
  existingPaymentInfo?: {
    receiptNumber?: string;
    amount?: number;
    paidAt?: any;
    collectorName?: string;
  };
}

async function processSingleCollection(input: SingleCollectionInput): Promise<SingleCollectionResult> {
  const {
    loanId,
    amount,
    paymentMethod = 'CASH',
    referenceNo = '',
    remarks = '',
    collectionDate,
    installmentId,
    clientMutationId,
    actionType = 'COLLECT',
    expectedInstallmentBalance,
    forceApplyNextInstallment = false,
    checkConflicts = false,
    user
  } = input;

  const payAmt = parseFloat(amount);
  if (!loanId || isNaN(payAmt) || payAmt <= 0) {
    return { status: 'FAILED', message: 'Valid loanId and amount are required' };
  }

  // 1. Idempotency check: prevent duplicate records on network retry or re-sync
  if (clientMutationId) {
    const existingByMutation = await Payment.findOne({ clientMutationId });
    if (existingByMutation) {
      const existingLoan = await Loan.findById(existingByMutation.loanId);
      return {
        status: 'ALREADY_SYNCED',
        message: 'Already synced previously',
        payment: existingByMutation,
        updatedLoan: existingLoan
          ? {
              outstandingTotal: existingLoan.outstandingTotal,
              totalPaid: existingLoan.totalPaid,
              status: existingLoan.status
            }
          : undefined
      };
    }
  }

  const loan = await Loan.findById(loanId).populate('groupId');
  if (!loan) {
    return { status: 'FAILED', message: 'Loan not found' };
  }

  // Branch authorization check for non-MAIN_ADMIN sync items
  if (user?.role !== 'MAIN_ADMIN' && user?.branchId && String(loan.branchId) !== String(user.branchId)) {
    return { status: 'FAILED', message: 'Forbidden: Loan belongs to a different branch' };
  }

  if (loan.status === 'CLOSED' || loan.status === 'SETTLED' || (loan.outstandingTotal || 0) <= 0) {
    return {
      status: checkConflicts ? 'CONFLICT' : 'FAILED',
      conflictReason: 'LOAN_CLOSED',
      message: `Cannot record collection on ${loan.status.toLowerCase()} loan (${loan.loanNumber})`
    };
  }

  // Parse collection date (defaulting to current noon to avoid UTC boundary shifts)
  let paymentDate = new Date();
  if (collectionDate) {
    const parsedDate = new Date(String(collectionDate).includes('T') ? collectionDate : `${collectionDate}T12:00:00`);
    if (!isNaN(parsedDate.getTime())) {
      paymentDate = parsedDate;
    }
  }

  // 2. Conflict Detection for Offline Sync (flag for review instead of silently overwriting/double-charging)
  if (checkConflicts && !forceApplyNextInstallment) {
    const getRecentPaymentInfo = async () => {
      const recent = await Payment.findOne({ loanId: loan._id, isReversed: false })
        .sort({ createdAt: -1 })
        .populate('collectorId', 'name')
        .lean();
      if (!recent) return undefined;
      return {
        receiptNumber: recent.receiptNumber,
        amount: recent.amount,
        paidAt: recent.paymentDate || recent.createdAt,
        collectorName: (recent.collectorId as any)?.name || 'Staff/Manager'
      };
    };

    if (installmentId) {
      const targetInst = await Installment.findById(installmentId);
      if (targetInst) {
        if (targetInst.status === 'PAID' || (targetInst.balanceAmount || 0) <= 0) {
          const existingPaymentInfo = await getRecentPaymentInfo();
          return {
            status: 'CONFLICT',
            conflictReason: 'INSTALLMENT_ALREADY_PAID',
            message: `Week #${targetInst.installmentNumber} was already marked paid while offline${existingPaymentInfo?.receiptNumber ? ` (${existingPaymentInfo.receiptNumber})` : ''}.`,
            existingPaymentInfo
          };
        }

        // Detect if a partial payment was made online after staff synced their offline sheet
        if (
          expectedInstallmentBalance !== undefined &&
          expectedInstallmentBalance !== null &&
          targetInst.balanceAmount < expectedInstallmentBalance
        ) {
          const existingPaymentInfo = await getRecentPaymentInfo();
          return {
            status: 'CONFLICT',
            conflictReason: 'PARTIAL_PAYMENT_CHANGED',
            message: `Week #${targetInst.installmentNumber} remaining due changed online from ₹${expectedInstallmentBalance} to ₹${targetInst.balanceAmount}.`,
            existingPaymentInfo
          };
        }
      }
    } else if (actionType === 'COLLECT') {
      const dayStart = new Date(paymentDate);
      dayStart.setUTCHours(0, 0, 0, 0);
      const dayEnd = new Date(paymentDate);
      dayEnd.setUTCHours(23, 59, 59, 999);
      const existingToday = await Payment.findOne({
        loanId: loan._id,
        isReversed: false,
        paymentDate: { $gte: dayStart, $lte: dayEnd }
      })
        .populate('collectorId', 'name')
        .lean();
      if (existingToday) {
        return {
          status: 'CONFLICT',
          conflictReason: 'DUPLICATE_SAME_DAY_COLLECTION',
          message: `A payment of ₹${existingToday.amount} was already recorded on this date (${existingToday.receiptNumber}).`,
          existingPaymentInfo: {
            receiptNumber: existingToday.receiptNumber,
            amount: existingToday.amount,
            paidAt: existingToday.paymentDate || existingToday.createdAt,
            collectorName: (existingToday.collectorId as any)?.name || 'Staff/Manager'
          }
        };
      }
    }
  }

  // Allocate payment across pending installments in sequence
  let pendingInstallments = await Installment.find({
    loanId: loan._id,
    status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] }
  }).sort({ installmentNumber: 1 });

  if (installmentId && !forceApplyNextInstallment) {
    const targetIdx = pendingInstallments.findIndex(i => String(i._id) === String(installmentId));
    if (targetIdx > 0) {
      const hasPriorOverdue = pendingInstallments.slice(0, targetIdx).some(
        inst => new Date(inst.dueDate).getTime() <= paymentDate.getTime()
      );
      if (!hasPriorOverdue) {
        const target = pendingInstallments.splice(targetIdx, 1)[0];
        pendingInstallments.unshift(target);
      }
    }
  }

  let remainingToAllocate = payAmt;
  const allocations: any[] = [];

  for (const inst of pendingInstallments) {
    if (remainingToAllocate <= 0) break;

    const dueOnInst = inst.balanceAmount;
    const allocateAmt = Math.min(remainingToAllocate, dueOnInst);

    inst.paidAmount += allocateAmt;
    inst.balanceAmount -= allocateAmt;
    remainingToAllocate -= allocateAmt;

    inst.paidDate = paymentDate;
    if (inst.balanceAmount <= 0) {
      inst.status = 'PAID';
    } else {
      inst.status = 'PARTIAL';
    }
    await inst.save();

    // Waterfall allocation without rounding: first fill principal, then interest, then savings
    const prevPaid = (inst.paidAmount || 0) - allocateAmt;
    const prevP = Math.min(prevPaid, inst.allocatedPrincipal || 0);
    const prevI = Math.min(Math.max(0, prevPaid - prevP), inst.allocatedInterest || 0);
    const prevS = Math.min(Math.max(0, prevPaid - prevP - prevI), inst.allocatedSavings || 0);

    const capP = Math.max(0, (inst.allocatedPrincipal || 0) - prevP);
    const capI = Math.max(0, (inst.allocatedInterest || 0) - prevI);
    const capS = Math.max(0, (inst.allocatedSavings || 0) - prevS);

    let principalPortion = Math.min(allocateAmt, capP);
    let rem = allocateAmt - principalPortion;
    let interestPortion = Math.min(rem, capI);
    rem -= interestPortion;
    let savingsPortion = Math.min(rem, capS);
    rem -= savingsPortion;
    if (rem > 0) {
      principalPortion += rem;
    }

    allocations.push({
      installmentId: inst._id,
      installmentNumber: inst.installmentNumber,
      amount: allocateAmt,
      principalPortion,
      interestPortion,
      savingsPortion
    });
  }

  // Generate unique collision-proof receipt number with atomic retry
  let payment: any;
  let attempts = 0;
  while (attempts < 5) {
    try {
      const loanBranch = await Branch.findById(loan.branchId);
      const receiptNumber = await getNextReceiptNumber(loanBranch?.code || 'PL');
      payment = await Payment.create({
        receiptNumber,
        ...(clientMutationId ? { clientMutationId } : {}),
        loanId: loan._id,
        customerId: loan.customerId,
        groupId: loan.groupId,
        branchId: loan.branchId,
        collectorId: user?.id,
        paymentDate: paymentDate,
        amount: payAmt,
        paymentMethod,
        referenceNo,
        remarks,
        allocations
      });
      break;
    } catch (err: any) {
      if (err.code === 11000) {
        // Check if collision happened specifically on clientMutationId from a simultaneous race
        if (clientMutationId) {
          const raced = await Payment.findOne({ clientMutationId });
          if (raced) {
            return {
              status: 'ALREADY_SYNCED',
              message: 'Already synced simultaneously',
              payment: raced
            };
          }
        }
        attempts++;
        continue;
      }
      throw err;
    }
  }

  // Update loan outstanding with exact waterfall allocations
  loan.totalPaid += payAmt;
  loan.outstandingTotal = Math.max(0, loan.outstandingTotal - payAmt);

  const totalAllocP = allocations.reduce((sum, a) => sum + (a.principalPortion || 0), 0);
  const totalAllocI = allocations.reduce((sum, a) => sum + (a.interestPortion || 0), 0);
  loan.outstandingPrincipal = Math.max(0, (loan.outstandingPrincipal || 0) - totalAllocP);
  loan.outstandingInterest = Math.max(0, (loan.outstandingInterest || 0) - totalAllocI);

  if (loan.outstandingTotal <= 0) {
    loan.status = 'CLOSED';
    loan.closedDate = paymentDate;
  } else if (loan.status === 'OVERDUE') {
    const remainingOverdue = await Installment.countDocuments({
      loanId: loan._id,
      status: 'OVERDUE'
    });
    if (remainingOverdue === 0) {
      loan.status = 'ACTIVE';
    }
  }
  await loan.save();

  // Record cashbook inflow
  await recordCashbookEntry({
    branchId: loan.branchId,
    transactionDate: paymentDate,
    type: 'CREDIT',
    accountType: paymentMethod === 'CASH' ? 'CASH' : 'BANK',
    category: `${(loan.groupId as any)?.name || 'LOAN'} COLLECTION RECEIVED`,
    amount: payAmt,
    vNo: payment.receiptNumber,
    relatedEntityType: 'COLLECTION',
    relatedEntityId: payment._id,
    description: `Collection receipt ${payment.receiptNumber} (${paymentMethod}). Remarks: ${remarks}`,
    createdById: user?.id
  });

  // Resolve or reduce any pending follow-up for this customer
  await FollowUp.updateMany(
    { customerId: loan.customerId, status: 'PENDING' },
    { $inc: { actualPending: -payAmt } }
  );
  await FollowUp.updateMany(
    { customerId: loan.customerId, actualPending: { $lte: 0 } },
    { $set: { status: 'RESOLVED' } }
  );

  invalidateLedgerCache(loan.branchId, payment.paymentDate);

  return {
    status: 'SYNCED',
    message: 'Collection recorded successfully',
    payment,
    updatedLoan: {
      outstandingTotal: loan.outstandingTotal,
      totalPaid: loan.totalPaid,
      status: loan.status
    }
  };
}

// Record payment collection
router.post('/record', async (req: Request, res: Response) => {
  try {
    const {
      loanId,
      amount,
      paymentMethod = 'CASH',
      referenceNo = '',
      remarks = '',
      collectionDate,
      installmentId,
      clientMutationId
    } = req.body;

    const result = await processSingleCollection({
      loanId,
      amount,
      paymentMethod,
      referenceNo,
      remarks,
      collectionDate,
      installmentId,
      clientMutationId,
      checkConflicts: false,
      user: req.user
    });

    if (result.status === 'FAILED') {
      const code = result.message?.includes('not found') ? 404 : result.message?.includes('Forbidden') ? 403 : 400;
      res.status(code).json({ success: false, message: result.message });
      return;
    }

    res.status(201).json({
      success: true,
      alreadySynced: result.status === 'ALREADY_SYNCED',
      message: result.message || 'Collection recorded successfully',
      payment: result.payment,
      updatedLoan: result.updatedLoan
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Idempotent Conflict-Aware Batch Sync for Offline Collection Staff Outbox
router.post('/sync-batch', requireRole('COLLECTION_STAFF', 'BRANCH_MANAGER', 'BRANCH_ADMIN', 'MAIN_ADMIN'), async (req: Request, res: Response) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ success: false, message: 'No offline items provided to sync' });
      return;
    }

    const results: any[] = [];
    for (const item of items) {
      try {
        if (!item.clientMutationId) {
          results.push({
            clientMutationId: item.clientMutationId || 'unknown',
            status: 'FAILED',
            message: 'Missing clientMutationId'
          });
          continue;
        }

        const resItem = await processSingleCollection({
          loanId: item.loanId,
          amount: item.amount,
          paymentMethod: 'CASH', // Offline collections are strictly CASH only
          remarks: item.remarks ? `${item.remarks} (Offline Sync)` : 'Offline field cash collection',
          collectionDate: item.collectionDate,
          installmentId: item.installmentId,
          clientMutationId: item.clientMutationId,
          actionType: item.actionType || 'COLLECT',
          expectedInstallmentBalance: item.expectedInstallmentBalance,
          forceApplyNextInstallment: Boolean(item.forceApplyNextInstallment),
          checkConflicts: true,
          user: req.user
        });

        results.push({
          clientMutationId: item.clientMutationId,
          status: resItem.status,
          receiptNumber: resItem.payment?.receiptNumber,
          payment: resItem.payment,
          updatedLoan: resItem.updatedLoan,
          conflictReason: resItem.conflictReason,
          message: resItem.message,
          existingPaymentInfo: resItem.existingPaymentInfo
        });
      } catch (err: any) {
        results.push({
          clientMutationId: item.clientMutationId,
          status: 'FAILED',
          message: err.message || 'Unexpected error syncing item'
        });
      }
    }

    res.json({
      success: true,
      results
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Fast 1-click Collect Entire Group
router.post('/record-group', async (req: Request, res: Response) => {
  try {
    const { groupId, weekday, paymentMethod = 'CASH', remarks = 'Full group collection', collectionDate } = req.body;
    if (!groupId) {
      res.status(400).json({ success: false, message: 'Valid groupId is required' });
      return;
    }

    const grp = await Group.findById(groupId);
    if (!grp) {
      res.status(404).json({ success: false, message: 'Group not found' });
      return;
    }
    if (!assertOwnBranch(req, res, grp.branchId)) return;

    const targetWeekday = weekday || grp.collectionDay || 'MONDAY';
    const routeInfo = getRouteDateForWeekday(targetWeekday);
    const { startOfDay, endOfDay } = routeInfo;
    // Target installment is matched against the route schedule, while physical cash is stamped on collectionDate
    let paymentDate = new Date();
    if (collectionDate) {
      const parsedDate = new Date(String(collectionDate).includes('T') ? collectionDate : `${collectionDate}T12:00:00.000Z`);
      if (!isNaN(parsedDate.getTime())) {
        paymentDate = parsedDate;
      }
    }

    const [loanBranch, loans] = await Promise.all([
      Branch.findById(grp.branchId).select('code').lean(),
      Loan.find({
        groupId: grp._id,
        status: { $in: ['ACTIVE', 'OVERDUE'] }
      })
    ]);

    const groupLoanIds = loans.map(l => l._id);
    const allUnpaidInsts = groupLoanIds.length > 0
      ? await Installment.find({
          loanId: { $in: groupLoanIds },
          status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] }
        }).sort({ installmentNumber: 1 })
      : [];

    const unpaidByLoan = new Map<string, any[]>();
    for (const inst of allUnpaidInsts) {
      const lid = String(inst.loanId);
      if (!unpaidByLoan.has(lid)) unpaidByLoan.set(lid, []);
      unpaidByLoan.get(lid)!.push(inst);
    }

    const branchCode = loanBranch?.code || 'PL';
    const recordedPayments: any[] = [];
    let groupTotalCollected = 0;

    for (const loan of loans) {
      // Find all unpaid installments in strict FIFO sequence
      const unpaidInsts = unpaidByLoan.get(String(loan._id)) || [];

      if (unpaidInsts.length === 0) {
        continue;
      }

      // Collect dues for ONE weekly installment per member in strict FIFO sequence
      const targetInst = unpaidInsts[0];
      const instsToPay = [targetInst];
      const payAmt = Math.min(loan.outstandingTotal, targetInst.balanceAmount);

      if (payAmt <= 0) continue;

      let remainingToAlloc = payAmt;
      const allocations: any[] = [];
      let totalAllocP = 0;
      let totalAllocI = 0;

      for (const inst of instsToPay) {
        if (remainingToAlloc <= 0) break;
        const alloc = Math.min(remainingToAlloc, inst.balanceAmount);
        const prevPaid = inst.paidAmount || 0;
        inst.paidAmount += alloc;
        inst.balanceAmount -= alloc;
        remainingToAlloc -= alloc;
        inst.paidDate = paymentDate;
        if (inst.balanceAmount <= 0) {
          inst.status = 'PAID';
        } else {
          inst.status = 'PARTIAL';
        }
        await inst.save();

        // Waterfall allocation without rounding: first fill principal, then interest, then savings
        const prevP = Math.min(prevPaid, inst.allocatedPrincipal || 0);
        const prevI = Math.min(Math.max(0, prevPaid - prevP), inst.allocatedInterest || 0);
        const prevS = Math.min(Math.max(0, prevPaid - prevP - prevI), inst.allocatedSavings || 0);

        const capP = Math.max(0, (inst.allocatedPrincipal || 0) - prevP);
        const capI = Math.max(0, (inst.allocatedInterest || 0) - prevI);
        const capS = Math.max(0, (inst.allocatedSavings || 0) - prevS);

        let principalPortion = Math.min(alloc, capP);
        let rem = alloc - principalPortion;
        let interestPortion = Math.min(rem, capI);
        rem -= interestPortion;
        let savingsPortion = Math.min(rem, capS);
        rem -= savingsPortion;
        if (rem > 0) {
          principalPortion += rem;
        }

        totalAllocP += principalPortion;
        totalAllocI += interestPortion;

        allocations.push({
          installmentId: inst._id,
          installmentNumber: inst.installmentNumber,
          amount: alloc,
          principalPortion,
          interestPortion,
          savingsPortion
        });
      }

      let payment: any;
      let attempts = 0;
      while (attempts < 5) {
        try {
          const receiptNumber = await getNextReceiptNumber(branchCode);
          payment = await Payment.create({
            receiptNumber,
            loanId: loan._id,
            customerId: loan.customerId,
            groupId: loan.groupId,
            branchId: loan.branchId,
            collectorId: req.user?.id,
            paymentDate,
            amount: payAmt,
            paymentMethod,
            remarks: `${remarks} - W${instsToPay[0].installmentNumber}`,
            allocations
          });
          break;
        } catch (err: any) {
          if (err.code === 11000) {
            attempts++;
            continue;
          }
          throw err;
        }
      }

      loan.totalPaid += payAmt;
      loan.outstandingTotal = Math.max(0, loan.outstandingTotal - payAmt);
      loan.outstandingInterest = Math.max(0, loan.outstandingInterest - totalAllocI);
      loan.outstandingPrincipal = Math.max(0, loan.outstandingPrincipal - totalAllocP);

      if (loan.outstandingTotal <= 0) {
        loan.status = 'CLOSED';
        loan.closedDate = paymentDate;
      } else if (loan.status === 'OVERDUE') {
        const remainingOverdue = unpaidInsts.slice(1).some(i => i.status === 'OVERDUE');
        if (!remainingOverdue) {
          loan.status = 'ACTIVE';
        }
      }
      await loan.save();

      await recordCashbookEntry({
        branchId: loan.branchId,
        transactionDate: paymentDate,
        type: 'CREDIT',
        accountType: paymentMethod === 'CASH' ? 'CASH' : 'BANK',
        category: `${grp.name} COLLECTION RECEIVED`,
        amount: payAmt,
        vNo: payment.receiptNumber,
        relatedEntityType: 'COLLECTION',
        relatedEntityId: payment._id,
        description: `Group collection receipt ${payment.receiptNumber} (${paymentMethod})`,
        createdById: req.user?.id
      });

      recordedPayments.push(payment);
      groupTotalCollected += payAmt;
    }

    if (recordedPayments.length > 0) {
      invalidateLedgerCache(grp.branchId, paymentDate);
    }

    res.status(201).json({
      success: true,
      message: `Group collection completed. Collected ₹${groupTotalCollected} across ${recordedPayments.length} borrowers`,
      count: recordedPayments.length,
      totalAmount: groupTotalCollected,
      payments: recordedPayments
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Printable receipt
router.get('/receipt/:receiptNumber', async (req: Request, res: Response) => {
  try {
    let payment = await Payment.findOne({ receiptNumber: req.params.receiptNumber })
      .populate('customerId', 'name phone customerId area')
      .populate('groupId', 'name collectionDay')
      .populate('branchId', 'name address phone')
      .populate('collectorId', 'name');

    if (!payment) {
      const found = await findTenantForId(() =>
        Payment.findOne({ receiptNumber: req.params.receiptNumber })
          .populate('customerId', 'name phone customerId area')
          .populate('groupId', 'name collectionDay')
          .populate('branchId', 'name address phone')
          .populate('collectorId', 'name')
      );
      if (found) payment = found.doc;
    }

    if (!payment) {
      res.status(404).json({ success: false, message: 'Receipt not found' });
      return;
    }
    if (req.user?.role === 'COLLECTION_STAFF' && !assertOwnBranch(req, res, payment.branchId)) return;

    res.json({ success: true, receipt: payment });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Controlled Payment Reversal / Undo (MAIN_ADMIN, BRANCH_ADMIN, BRANCH_MANAGER, or COLLECTION_STAFF for own payment)
router.post('/reverse/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER', 'COLLECTION_STAFF'), async (req: Request, res: Response) => {
  try {
    const payment = await Payment.findById(req.params.id);
    if (!payment) {
      res.status(404).json({ success: false, message: 'Payment not found' });
      return;
    }
    if (!assertOwnBranch(req, res, payment.branchId)) return;
    if ((payment as any).isReversed) {
      res.status(400).json({ success: false, message: 'Payment has already been reversed' });
      return;
    }

    if (req.user?.role === 'COLLECTION_STAFF') {
      const isOwner = String(payment.collectorId) === String(req.user?.id) || String(payment.collectorId) === String(req.user?._id);
      if (!isOwner) {
        res.status(403).json({ success: false, message: 'Field staff can only undo collections they personally recorded' });
        return;
      }
    }

    const loan = await Loan.findById(payment.loanId);
    if (loan) {
      loan.totalPaid = Math.max(0, (loan.totalPaid || 0) - payment.amount);
      loan.outstandingTotal = Math.min(
        loan.totalPayable || (loan.principal + (loan.interestAmount || 0)),
        (loan.outstandingTotal || 0) + payment.amount
      );

      let reversedP = 0;
      let reversedI = 0;

      const todayMidnight = new Date(`${new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0]}T00:00:00.000Z`);

      // Reverse installment allocations
      for (const alloc of payment.allocations) {
        reversedP += (alloc.principalPortion || 0);
        reversedI += (alloc.interestPortion || 0);
        const inst = await Installment.findById(alloc.installmentId);
        if (inst) {
          inst.paidAmount = Math.max(0, (inst.paidAmount || 0) - (alloc.amount || 0));
          inst.balanceAmount = Math.min(inst.expectedAmount, (inst.balanceAmount || 0) + (alloc.amount || 0));
          if (inst.paidAmount <= 0) {
            inst.paidDate = null; // REMOVE DATE COLLECTED ALSO
            inst.status = new Date(inst.dueDate).getTime() < todayMidnight.getTime() ? 'OVERDUE' : 'PENDING';
          } else {
            inst.status = 'PARTIAL';
          }
          await inst.save();
        }
      }

      loan.outstandingPrincipal = Math.min(loan.principal, (loan.outstandingPrincipal || 0) + reversedP);
      loan.outstandingInterest = Math.min(loan.interestAmount || 0, (loan.outstandingInterest || 0) + reversedI);

      if (loan.status === 'CLOSED' || loan.status === 'SETTLED') {
        const hasOverdueInst = await Installment.exists({ loanId: loan._id, status: 'OVERDUE', balanceAmount: { $gt: 0 } });
        loan.status = hasOverdueInst ? 'OVERDUE' : 'ACTIVE';
        loan.closedDate = null;
      }
      await loan.save();
    }

    // Cleanly delete matching CashTransaction(s) created for this collection
    const escapedReceipt = String(payment.receiptNumber || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await CashTransaction.deleteMany({
      branchId: payment.branchId,
      $or: [
        { relatedEntityId: payment._id },
        ...(escapedReceipt ? [{ description: { $regex: escapedReceipt, $options: 'i' } }] : [])
      ]
    });

    // Deduct payment amount from branch cash/bank balance
    const branch = await Branch.findById(payment.branchId);
    if (branch) {
      if (payment.paymentMethod === 'CASH') {
        branch.cashBalance = Math.max(0, (branch.cashBalance || 0) - payment.amount);
      } else {
        branch.bankBalance = Math.max(0, (branch.bankBalance || 0) - payment.amount);
      }
      await branch.save();
    }

    // Invalidate ledger cache from this payment date forward
    invalidateLedgerCache(payment.branchId, payment.paymentDate);

    // Completely delete the payment record
    await Payment.findByIdAndDelete(payment._id);

    res.json({ success: true, message: 'Collection undone successfully. The installment has been restored to unpaid.' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
