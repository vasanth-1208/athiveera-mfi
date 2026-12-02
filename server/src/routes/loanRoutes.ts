import { Router, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Loan } from '../models/Loan';
import { Customer } from '../models/Customer';
import { Group } from '../models/Group';
import { Branch } from '../models/Branch';
import { Installment } from '../models/Installment';
import { Payment } from '../models/Payment';
import { FollowUp } from '../models/FollowUp';
import { User } from '../models/User';
import { calculateLoanSchedule, getNextWeekdayDate, calculateInstallmentDueDate } from '../services/loanCalculator';
import { calculateEarlySettlement } from '../services/earlySettlementService';
import { recordCashbookEntry } from '../services/cashbookService';
import { invalidateLedgerCache } from './cashbookRoutes';
import { invalidateDashboardCache } from './dashboardRoutes';
import { getNextReceiptNumber } from '../services/receiptService';
import { getNextCustomerId } from '../services/customerService';
import { authenticate } from '../middleware/auth';
import { assertOwnBranch, enforceBranchScope, requireRole } from '../middleware/roles';
import { Enquiry } from '../models/Enquiry';
import { LoanTier } from '../models/LoanTier';
import { tenantContext, withTenant, isMadathukulamBranch } from '../config/tenantContext';
import { attachBranchRef, mapAcrossBranches, resolveScopedBranchId } from '../utils/branchScope';
import { mergeLedgerReceipts } from '../utils/ledgerReceipts';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);

const OVERDUE_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
const overdueSyncLastRun = new Map<string, number>();

async function syncOverdueLoansForBranch(branchId: any, todayMidnight: Date): Promise<void> {
  const branchLoanFilter: any = branchId ? { branchId, status: 'ACTIVE' } : { status: 'ACTIVE' };
  const activeLoanIds = await Loan.find(branchLoanFilter).distinct('_id');
  if (activeLoanIds.length === 0) return;

  const loanIdsWithOverdueInsts = await Installment.distinct('loanId', {
    loanId: { $in: activeLoanIds },
    dueDate: { $lt: todayMidnight },
    balanceAmount: { $gt: 0 },
    status: { $in: ['OVERDUE', 'PENDING', 'PARTIAL'] }
  });
  if (loanIdsWithOverdueInsts.length === 0) return;

  await Promise.all([
    Loan.updateMany(
      { _id: { $in: loanIdsWithOverdueInsts }, status: 'ACTIVE' },
      { $set: { status: 'OVERDUE' } }
    ),
    Installment.updateMany(
      { loanId: { $in: loanIdsWithOverdueInsts }, dueDate: { $lt: todayMidnight }, balanceAmount: { $gt: 0 }, status: 'PENDING' },
      { $set: { status: 'OVERDUE' } }
    )
  ]);
}

function scheduleOverdueSyncForBranch(branchId: any, todayMidnight: Date): Promise<void> | void {
  const tenantKey = branchId ? String(branchId) : 'PL';
  if (process.env.NODE_ENV === 'test') {
    return withTenant(tenantKey, () => syncOverdueLoansForBranch(branchId, todayMidnight));
  }
  const cacheKey = `${tenantKey}:${todayMidnight.toISOString().slice(0, 10)}`;
  const now = Date.now();
  const lastRun = overdueSyncLastRun.get(cacheKey) || 0;
  if (now - lastRun < OVERDUE_SYNC_COOLDOWN_MS) return;

  overdueSyncLastRun.set(cacheKey, now);
  void withTenant(tenantKey, () => syncOverdueLoansForBranch(branchId, todayMidnight)).catch(() => {
    overdueSyncLastRun.delete(cacheKey);
  });
}

// List loans with filters
router.get('/', async (req: Request, res: Response) => {
  try {
    const { branchId, status, groupId, customerId, cycle, assignedStaffId, collectionDay, search, page = 1, limit = 200 } = req.query;
    const targetBranchId = req.user?.role === 'COLLECTION_STAFF'
      ? (req.user?.branchId ? String(req.user.branchId) : undefined)
      : resolveScopedBranchId(req, branchId);

    const p = Math.max(1, parseInt(String(page)) || 1);
    const l = Math.max(1, parseInt(String(limit)) || 200);
    const skip = (p - 1) * l;
    const isConsolidated = !targetBranchId;
    const todayMidnight = new Date(`${new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().split('T')[0]}T00:00:00.000Z`);

    const perBranch = await mapAcrossBranches(targetBranchId, async (branch) => {
      const query: any = {};
      if (branch._id) query.branchId = branch._id;

      if (req.user?.role === 'COLLECTION_STAFF') {
        const staffId = req.user?.id || req.user?._id;
        query.$or = [
          { assignedStaffId: staffId },
          { 'verification.verifiedBy': staffId }
        ];
      }

      if (status && status !== 'ALL') query.status = status;
      if (groupId) query.groupId = groupId;
      if (customerId) query.customerId = customerId;
      if (cycle) query.cycle = parseInt(String(cycle));
      if (assignedStaffId) query.assignedStaffId = assignedStaffId;

      if (collectionDay && collectionDay !== 'ALL') {
        const groupDayFilter: any = { collectionDay };
        if (branch._id) groupDayFilter.branchId = branch._id;
        const matchingDayGroupIds = await Group.find(groupDayFilter).distinct('_id');
        const dayOrClauses: any[] = [
          { collectionDay: collectionDay },
          { groupId: { $in: matchingDayGroupIds } }
        ];
        if (collectionDay === 'MONTHLY') {
          dayOrClauses.push({ repaymentFrequency: 'MONTHLY' });
        }
        const dayFilter = { $or: dayOrClauses };
        if (query.$and) {
          query.$and.push(dayFilter);
        } else if (query.$or) {
          query.$and = [{ $or: query.$or }, dayFilter];
          delete query.$or;
        } else {
          query.$or = dayFilter.$or;
        }
      }

      if (search && String(search).trim()) {
        const sTerm = String(search).trim();
        const sRegex = new RegExp(sTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const custFilter: any = { $or: [{ name: sRegex }, { phone: sRegex }, { customerId: sRegex }] };
        const grpFilter: any = { $or: [{ name: sRegex }, { groupCode: !isNaN(Number(sTerm)) ? Number(sTerm) : -1 }] };
        if (branch._id) {
          custFilter.branchId = branch._id;
          grpFilter.branchId = branch._id;
        }
        const [matchingCustomerIds, matchingGroupIds] = await Promise.all([
          Customer.find(custFilter).distinct('_id'),
          Group.find(grpFilter).distinct('_id')
        ]);

        const searchFilter = {
          $or: [
            { loanNumber: sRegex },
            { customerName: sRegex },
            { customerPhone: sRegex },
            { customerId: { $in: matchingCustomerIds } },
            { groupId: { $in: matchingGroupIds } }
          ]
        };
        if (query.$and) {
          query.$and.push(searchFilter);
        } else if (query.$or) {
          query.$and = [{ $or: query.$or }, searchFilter];
          delete query.$or;
        } else {
          query.$or = searchFilter.$or;
        }
      }

      // Auto-mark ACTIVE loans with past-due installments as OVERDUE (throttled background sync in prod)
      const syncPromise = scheduleOverdueSyncForBranch(branch._id, todayMidnight);
      if (syncPromise) {
        await syncPromise;
      }

      const branchSkip = isConsolidated ? 0 : skip;
      const branchLimit = isConsolidated ? skip + l : l;

      const [total, loans] = await Promise.all([
        Loan.countDocuments(query),
        Loan.find(query)
          .populate('customerId', 'name phone customerId area smartCardNumber aadharNumber voterIdNumber panNumber')
          .populate('groupId', 'name collectionDay groupCode monthlyScheduleType monthlyDayOfMonth monthlyWeekOrdinal monthlyWeekday')
          .populate('branchId', 'name code')
          .populate('assignedStaffId', 'name username phone')
          .sort({ createdAt: -1 })
          .skip(branchSkip)
          .limit(branchLimit)
          .lean()
      ]);

      if (status === 'OVERDUE') {
        const loanIds = loans.filter(ln => ln.status === 'OVERDUE').map(ln => ln._id);
        const overdueInsts = loanIds.length > 0
          ? await Installment.find({
              loanId: { $in: loanIds },
              status: 'OVERDUE',
              balanceAmount: { $gt: 0 }
            }).select('loanId balanceAmount').lean()
          : [];

        const overdueMap: Record<string, { amount: number; weeks: number }> = {};
        for (const inst of overdueInsts) {
          const key = inst.loanId.toString();
          if (!overdueMap[key]) overdueMap[key] = { amount: 0, weeks: 0 };
          overdueMap[key].amount += inst.balanceAmount || 0;
          overdueMap[key].weeks += 1;
        }

        loans.forEach((ln: any) => {
          const key = ln._id.toString();
          ln.overdueAmount = overdueMap[key]?.amount ?? 0;
          ln.overdueWeeks = overdueMap[key]?.weeks ?? 0;
        });
      }

      return {
        total,
        loans: loans.map((ln: any) => attachBranchRef(ln, branch))
      };
    });

    const total = perBranch.reduce((s, r) => s + r.total, 0);
    let loans = perBranch.flatMap(r => r.loans);
    if (perBranch.length > 1) {
      loans.sort((a: any, b: any) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      loans = loans.slice(skip, skip + l);
    }

    res.json({
      success: true,
      loans,
      pagination: {
        page: p,
        limit: l,
        total,
        pages: Math.ceil(total / l)
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/loans/presets - Fetch standardized microfinance loan templates from MongoDB LoanTier collection
router.get('/presets', async (req: Request, res: Response) => {
  try {
    const tiers = await LoanTier.find({ isActive: true }).sort({ sortOrder: 1, principal: 1 }).lean();
    res.json({
      success: true,
      presets: tiers,
      tiers
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Single loan details + schedule + payments
router.get('/:id', async (req: Request, res: Response) => {
  try {
    let loan = await Loan.findById(req.params.id)
      .populate('customerId')
      .populate('groupId')
      .populate('branchId')
      .populate('assignedStaffId', 'name username phone')
      .populate('verification.verifiedBy', 'name username phone')
      .populate('approvedBy', 'name username');

    // Cross-tenant fallback: If not found in current tenant, check the alternate tenant
    if (!loan) {
      const currentStore = tenantContext.getStore();
      const altTenant = currentStore?.isMadathukulam ? 'PL' : 'MD';
      loan = await withTenant(altTenant, async () => {
        return Loan.findById(req.params.id)
          .populate('customerId')
          .populate('groupId')
          .populate('branchId')
          .populate('assignedStaffId', 'name username phone')
          .populate('verification.verifiedBy', 'name username phone')
          .populate('approvedBy', 'name username');
      });
    }

    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }

    if (
      req.user?.role !== 'MAIN_ADMIN' &&
      req.user?.role !== 'BRANCH_ADMIN' &&
      String((loan.branchId as any)?._id || loan.branchId) !== String(req.user?.branchId)
    ) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }

    const loanBranchCode = isMadathukulamBranch(String((loan.branchId as any)?._id || loan.branchId)) ? 'MD' : 'PL';

    let installments = await withTenant(loanBranchCode, async () => {
      return Installment.find({ loanId: loan!._id }).sort({ installmentNumber: 1 });
    });
    const rawPayments = await withTenant(loanBranchCode, async () => {
      return Payment.find({ loanId: loan!._id, isReversed: false })
        .populate('collectorId', 'name')
        .sort({ paymentDate: -1 });
    });

    // Auto-repair installments only for standard non-custom loans without custom slabs
    const loanBranchId = String((loan.branchId as any)?._id || loan.branchId || '');
    const isCustomLoan = (loan as any).loanCategory === 'CUSTOM' || (loan as any).productType === 'CUSTOM' || (Array.isArray((loan as any).slabs) && (loan as any).slabs.length > 0);
    if (!isCustomLoan && loan.tenureWeeks && loan.principal && installments.length > 0) {
      const preset = await LoanTier.findOne({ principal: loan.principal, tenureWeeks: loan.tenureWeeks, isActive: true }).lean();
      if (preset && preset.schedule.length > 0) {
        const firstPresetP = preset.schedule[0]?.principal;
        if (firstPresetP && installments[0].allocatedPrincipal !== firstPresetP && installments[0].status === 'PENDING') {
          await withTenant(loanBranchId, async () => {
            for (const inst of installments) {
              if (inst.status === 'PENDING' && inst.paidAmount === 0) {
                const match = preset.schedule.find(s => s.week === inst.installmentNumber);
                if (match) {
                  inst.allocatedPrincipal = match.principal;
                  inst.allocatedInterest = match.interest;
                  inst.allocatedSavings = match.savings;
                  inst.expectedAmount = match.total;
                  inst.balanceAmount = match.total;
                  await inst.save();
                }
              }
            }
            // Reload refreshed installments
            installments = await Installment.find({ loanId: loan!._id }).sort({ installmentNumber: 1 });
          });
        }
      }
    }

    const totalPaid = (loan.status === 'SETTLED' || loan.status === 'CLOSED')
      ? (loan.totalPayable || loan.totalPaid || 0)
      : installments.reduce((acc, inst) => acc + (inst.paidAmount || 0), 0);
    const outstandingTotal = (loan.status === 'SETTLED' || loan.status === 'CLOSED')
      ? 0
      : Math.max(0, (loan.totalPayable || 0) - totalPaid);

    const payments = mergeLedgerReceipts(loan, installments, rawPayments);

    res.json({
      success: true,
      loan: {
        ...(loan.toObject ? loan.toObject() : loan),
        totalPaid,
        outstandingTotal
      },
      installments,
      payments
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Calculate loan terms preview (dry run)
router.post('/calculate', async (req: Request, res: Response) => {
  try {
    const { principal, productType, docCharges, savingsAmount, tenureWeeks, startDate, collectionDay } = req.body;
    if (!principal) {
      res.status(400).json({ success: false, message: 'Principal amount is required' });
      return;
    }

    const result = await calculateLoanSchedule({
      principal: parseFloat(principal),
      productType,
      docCharges: docCharges ? parseFloat(docCharges) : undefined,
      savingsAmount: savingsAmount ? parseFloat(savingsAmount) : undefined,
      tenureWeeks: tenureWeeks ? parseInt(tenureWeeks) : undefined,
      startDate: startDate ? new Date(startDate) : new Date(),
      collectionDay
    });

    res.json({ success: true, calculation: result });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Apply for a loan (Status: SUBMITTED or PENDING_VERIFICATION)
router.post('/apply', async (req: Request, res: Response) => {
  try {
    const { customerId, groupId, principal, productType, tenureWeeks, notes, assignedStaffId, cycle } = req.body;
    if (!customerId || !groupId || !principal) {
      res.status(400).json({ success: false, message: 'Customer, group, and principal are required' });
      return;
    }

    const customer = await Customer.findById(customerId);
    const group = await Group.findById(groupId);
    if (!customer || !group) {
      res.status(404).json({ success: false, message: 'Customer or Group not found' });
      return;
    }

    const branchId = group.branchId;

    if (!group.headCustomerId && (!group.headName || !group.headName.trim())) {
      group.headCustomerId = customer._id;
      group.headName = customer.name;
      group.headPhone = customer.phone || '';
      await group.save();
    }

    const calc = await calculateLoanSchedule({
      principal: parseFloat(principal),
      productType,
      tenureWeeks: tenureWeeks ? parseInt(tenureWeeks) : undefined,
      startDate: new Date(),
      collectionDay: group.collectionDay
    });

    const branch = await Branch.findById(group.branchId);
    const bCode = (branch?.code || 'PL').trim().toUpperCase();
    const priorCustomerLoansCount = await Loan.countDocuments({ customerId: customer._id });
    const parsedCycle = cycle !== undefined ? Math.floor(Number(cycle)) : 0;
    const effectiveCycle = parsedCycle >= 1 ? parsedCycle : Math.max(group.cycle || 1, priorCustomerLoansCount + 1);
    const cycleSuffix = effectiveCycle > 1 ? `-C${effectiveCycle}` : '';
    const loanNumber = `ATH-${bCode}-LN-${group.groupCode}-${customer.customerId}${cycleSuffix}`;

    let staffName = '';
    let initialStatus: any = 'SUBMITTED';
    let assignedDate: Date | null = null;

    if (assignedStaffId) {
      const staffUser = await User.findById(assignedStaffId);
      if (staffUser) {
        staffName = staffUser.name;
        initialStatus = 'PENDING_VERIFICATION';
        assignedDate = new Date();
      }
    }

    const loan = await Loan.create({
      loanNumber,
      customerId: customer._id,
      groupId: group._id,
      branchId,
      cycle: effectiveCycle,
      productType: calc.productType,
      principal: calc.principal,
      interestRate: calc.interestRate,
      interestAmount: calc.interestAmount,
      docCharges: calc.docCharges,
      savingsAmount: calc.savingsAmount,
      totalPayable: calc.totalPayable,
      tenureWeeks: calc.tenureWeeks,
      repaymentFrequency: 'WEEKLY',
      status: initialStatus,
      assignedStaffId: assignedStaffId || null,
      assignedStaffName: staffName,
      assignedAt: assignedDate,
      verification: {
        smartCardNumber: '',
        aadharNumber: '',
        voterIdNumber: '',
        panNumber: '',
        remarks: '',
        verifiedBy: null,
        verifiedByName: '',
        verifiedAt: null,
        status: 'PENDING'
      },
      outstandingPrincipal: calc.principal,
      outstandingInterest: calc.interestAmount,
      outstandingTotal: calc.totalPayable,
      totalPaid: 0,
      notes: notes || ''
    });

    invalidateDashboardCache(loan.branchId);
    res.status(201).json({ success: true, loan });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Assign or Reassign / Transfer Staff (Manager & Admin)
router.put('/:id/assign-staff', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { staffId, transferType = 'PERMANENT', remarks = '' } = req.body;
    const loan = await Loan.findById(req.params.id);
    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }
    if (!assertOwnBranch(req, res, loan.branchId)) return;

    const isTemporary = transferType === 'TEMPORARY';
    loan.transferType = isTemporary ? 'TEMPORARY' : 'PERMANENT';
    loan.isTemporaryTransfer = isTemporary;
    loan.transferRemarks = remarks;

    if (staffId && staffId !== 'MANAGER') {
      const staffUser = await User.findById(staffId);
      if (!staffUser) {
        res.status(404).json({ success: false, message: 'Collection staff member not found' });
        return;
      }
      loan.assignedStaffId = staffUser._id as any;
      loan.assignedStaffName = staffUser.name;
      loan.assignedAt = new Date();

      if (!isTemporary && loan.groupId) {
        await Group.findByIdAndUpdate(loan.groupId, {
          staffId: staffUser._id,
          staffName: staffUser.name
        });
      }
    } else {
      // Reassign to current Manager
      const mgrId = req.user?.id || req.user?._id;
      const mgrName = req.user?.name || req.user?.username || 'Branch Manager';
      loan.assignedStaffId = mgrId as any;
      loan.assignedStaffName = mgrName;
      loan.assignedAt = new Date();

      if (!isTemporary && loan.groupId) {
        await Group.findByIdAndUpdate(loan.groupId, {
          staffId: mgrId as any,
          staffName: mgrName
        });
      }
    }

    await loan.save();
    invalidateDashboardCache(loan.branchId);
    res.json({
      success: true,
      loan,
      message: `Loan successfully transferred to ${loan.assignedStaffName} (${isTemporary ? 'One-Time Temporary' : 'Until Changed'})`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Bulk Loan Transfer (Manager & Admin)
router.post('/transfer-bulk', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { loanIds, staffId, transferType = 'PERMANENT', remarks = '' } = req.body;

    if (!Array.isArray(loanIds) || loanIds.length === 0) {
      res.status(400).json({ success: false, message: 'At least one loan must be selected for transfer' });
      return;
    }

    let targetStaffId: any = null;
    let targetStaffName = 'Branch Manager';

    if (staffId && staffId !== 'MANAGER') {
      const staffUser = await User.findById(staffId);
      if (!staffUser) {
        res.status(404).json({ success: false, message: 'Collection staff member not found' });
        return;
      }
      targetStaffId = staffUser._id;
      targetStaffName = staffUser.name;
    } else {
      targetStaffId = req.user?.id || req.user?._id;
      targetStaffName = req.user?.name || req.user?.username || 'Branch Manager';
    }

    const isTemporary = transferType === 'TEMPORARY';

    const bulkFilter: any = { _id: { $in: loanIds } };
    if (req.user?.role !== 'MAIN_ADMIN') {
      bulkFilter.branchId = req.user?.branchId;
    }
    const result = await Loan.updateMany(
      bulkFilter,
      {
        $set: {
          assignedStaffId: targetStaffId,
          assignedStaffName: targetStaffName,
          assignedAt: new Date(),
          transferType: isTemporary ? 'TEMPORARY' : 'PERMANENT',
          isTemporaryTransfer: isTemporary,
          transferRemarks: remarks
        }
      }
    );

    // If permanent transfer, also update associated groups (scoped to permitted loans)
    if (!isTemporary && targetStaffId) {
      const loanScope: any = { _id: { $in: loanIds } };
      if (req.user?.role !== 'MAIN_ADMIN') {
        loanScope.branchId = req.user?.branchId;
      }
      const loans = await Loan.find(loanScope).select('groupId');
      const groupIds = [...new Set(loans.map(l => l.groupId).filter(Boolean))];
      if (groupIds.length > 0) {
        await Group.updateMany(
          { _id: { $in: groupIds } },
          { $set: { staffId: targetStaffId, staffName: targetStaffName } }
        );
      }
    }

    invalidateDashboardCache(req.user?.role !== 'MAIN_ADMIN' ? req.user?.branchId : undefined);
    res.json({
      success: true,
      modifiedCount: result.modifiedCount,
      message: `${result.modifiedCount} loan(s) successfully transferred to ${targetStaffName} (${isTemporary ? 'One-Time Temporary' : 'Until Changed'})`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Update Loan Record (Manager & Admin - all fields)
router.put('/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const loan = await Loan.findById(req.params.id);
    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }

    if (req.user?.role !== 'MAIN_ADMIN' && String(loan.branchId) !== String(req.user?.branchId)) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }

    const {
      loanNumber,
      principal,
      interestAmount,
      docCharges,
      savingsAmount,
      totalPayable,
      outstandingTotal,
      totalPaid,
      tenureWeeks,
      status,
      collectionDay,
      assignedStaffId,
      assignedStaffName,
      customerName,
      customerPhone,
      spouseName,
      nomineeName,
      nomineePhone,
      notes,
      repaymentFrequency,
      loanCategory,
      cycle
    } = req.body;

    // Detect Customer ID remapping from either req.body.customerId or embedded inside loanNumber
    const oldCustomerId = loan.customerId;
    let targetCustomer: any = null;

    let detectedCustId: string | null = null;
    if (loanNumber && String(loanNumber).trim()) {
      const match = String(loanNumber).trim().match(/ATH-[A-Z]+-CUST-\d+/i);
      if (match) {
        detectedCustId = match[0].toUpperCase();
      } else {
        const shortMatch = String(loanNumber).trim().match(/CUST-\d+/i);
        if (shortMatch) {
          detectedCustId = shortMatch[0].toUpperCase();
        }
      }
    }

    if (req.body.customerId) {
      const cid = String(req.body.customerId).trim();
      if (mongoose.Types.ObjectId.isValid(cid)) {
        targetCustomer = await Customer.findById(cid);
      }
      if (!targetCustomer) {
        targetCustomer = await Customer.findOne({ customerId: cid.toUpperCase() });
      }
    } else if (detectedCustId) {
      targetCustomer = await Customer.findOne({
        $or: [
          { customerId: detectedCustId },
          { customerId: { $regex: detectedCustId + '$', $options: 'i' } }
        ]
      });
    }

    const isCustomerRemapped = targetCustomer && String(targetCustomer._id) !== String(oldCustomerId);

    if (loanNumber) loan.loanNumber = loanNumber;
    if (isCustomerRemapped) {
      loan.customerId = targetCustomer._id;
      if (!customerName || customerName === loan.customerName) {
        loan.customerName = targetCustomer.name;
      }
      if (!customerPhone || customerPhone === loan.customerPhone) {
        loan.customerPhone = targetCustomer.phone;
      }
    }
    if (principal !== undefined) loan.principal = Number(principal);
    if (interestAmount !== undefined) loan.interestAmount = Number(interestAmount);
    if (docCharges !== undefined) loan.docCharges = Number(docCharges);
    if (savingsAmount !== undefined) loan.savingsAmount = Number(savingsAmount);
    if (totalPayable !== undefined) loan.totalPayable = Number(totalPayable);
    if (outstandingTotal !== undefined) loan.outstandingTotal = Number(outstandingTotal);
    if (totalPaid !== undefined) loan.totalPaid = Number(totalPaid);
    if (tenureWeeks !== undefined) loan.tenureWeeks = Number(tenureWeeks);
    if (status) loan.status = status;
    if (collectionDay) loan.collectionDay = collectionDay;
    if (assignedStaffId !== undefined) loan.assignedStaffId = assignedStaffId || null;
    if (assignedStaffName !== undefined) loan.assignedStaffName = assignedStaffName;
    if (!isCustomerRemapped) {
      if (customerName !== undefined) loan.customerName = customerName;
      if (customerPhone !== undefined) loan.customerPhone = customerPhone;
    }
    if (spouseName !== undefined) loan.spouseName = spouseName;
    if (nomineeName !== undefined) loan.nomineeName = nomineeName;
    if (nomineePhone !== undefined) loan.nomineePhone = nomineePhone;
    if (notes !== undefined) loan.notes = notes;
    if (repaymentFrequency !== undefined) loan.repaymentFrequency = repaymentFrequency;
    if (loanCategory !== undefined) loan.loanCategory = loanCategory;
    if (cycle !== undefined && Number(cycle) >= 1) loan.cycle = Math.floor(Number(cycle));
    if (req.body.monthlyScheduleType !== undefined) loan.monthlyScheduleType = req.body.monthlyScheduleType;
    if (req.body.monthlyDayOfMonth !== undefined) loan.monthlyDayOfMonth = req.body.monthlyDayOfMonth;
    if (req.body.monthlyWeekOrdinal !== undefined) loan.monthlyWeekOrdinal = req.body.monthlyWeekOrdinal;
    if (req.body.monthlyWeekday !== undefined) loan.monthlyWeekday = req.body.monthlyWeekday;

    await loan.save();

    if (isCustomerRemapped && targetCustomer) {
      // 1. Re-map all installments of this loan to the new customer
      await Installment.updateMany(
        { loanId: loan._id },
        { $set: { customerId: targetCustomer._id } }
      );

      // 2. Re-map all payments of this loan to the new customer
      await Payment.updateMany(
        { loanId: loan._id },
        { $set: { customerId: targetCustomer._id } }
      );

      // 3. Re-map all followups
      await FollowUp.updateMany(
        { loanId: loan._id },
        { $set: { customerId: targetCustomer._id } }
      );

      // 4. Update the new customer with active group and status
      if (loan.status === 'ACTIVE' || loan.status === 'OVERDUE') {
        targetCustomer.activeGroupId = loan.groupId;
        targetCustomer.status = 'ACTIVE';
      }
      if (loan.area && !targetCustomer.area) {
        targetCustomer.area = loan.area;
      }
      await targetCustomer.save();

      // 5. Update group head if applicable
      if (loan.groupId) {
        const grp = await Group.findById(loan.groupId);
        if (grp && (String(grp.headCustomerId) === String(oldCustomerId) || grp.headName === loan.customerName)) {
          grp.headCustomerId = targetCustomer._id;
          grp.headName = targetCustomer.name;
          if (targetCustomer.phone) grp.headPhone = targetCustomer.phone;
          await grp.save();
        }
      }

      // 6. Handle old customer activeGroupId if they have no other active loans
      if (oldCustomerId) {
        const otherActiveLoans = await Loan.find({
          customerId: oldCustomerId,
          status: { $in: ['ACTIVE', 'OVERDUE'] },
          _id: { $ne: loan._id }
        });
        if (otherActiveLoans.length === 0) {
          await Customer.findByIdAndUpdate(oldCustomerId, {
            activeGroupId: null
          });
        } else {
          await Customer.findByIdAndUpdate(oldCustomerId, {
            activeGroupId: otherActiveLoans[0].groupId
          });
        }
      }
    } else if (loan.customerId) {
      const custUpdates: any = {};
      if (customerName) custUpdates.name = customerName;
      if (customerPhone) custUpdates.phone = customerPhone;
      if (spouseName) custUpdates.spouseName = spouseName;
      if (nomineeName) custUpdates.nomineeName = nomineeName;
      if (nomineePhone) custUpdates.nomineePhone = nomineePhone;
      if (Object.keys(custUpdates).length > 0) {
        await Customer.findByIdAndUpdate(loan.customerId, custUpdates);
      }
    }

    invalidateLedgerCache(loan.branchId, loan.disbursedDate || loan.createdAt);

    res.json({ success: true, loan, message: 'Loan account updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete Loan Record (MAIN_ADMIN, BRANCH_ADMIN, or BRANCH_MANAGER for own branch)
router.delete('/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const loan = await Loan.findById(req.params.id);
    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }
    if (!assertOwnBranch(req, res, loan.branchId)) return;

    const { CashTransaction } = await import('../models/CashTransaction');
    await Promise.all([
      Installment.deleteMany({ loanId: loan._id }),
      Payment.deleteMany({ loanId: loan._id }),
      CashTransaction.deleteMany({ relatedEntityId: loan._id })
    ]);
    await Loan.findByIdAndDelete(req.params.id);
    invalidateLedgerCache(loan.branchId, loan.disbursedDate || loan.createdAt);

    res.json({ success: true, message: `Loan account ${loan.loanNumber} deleted successfully` });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Submit Field Verification (Assigned Staff or Manager/Admin)
router.post('/:id/verify', async (req: Request, res: Response) => {
  try {
    const { smartCardNumber, aadharNumber, voterIdNumber, panNumber, remarks } = req.body;
    if (!smartCardNumber || !aadharNumber || !voterIdNumber || !panNumber) {
      res.status(400).json({ 
        success: false, 
        message: 'All 4 verification numbers are mandatory: Smart Card No, Aadhaar No, Voter ID No, and PAN No.' 
      });
      return;
    }

    const loan = await Loan.findById(req.params.id);
    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }
    if (!assertOwnBranch(req, res, loan.branchId)) return;

    // Collection staff can only verify loans assigned to them
    const currentUserId = req.user?.id || req.user?._id;
    if (req.user?.role === 'COLLECTION_STAFF') {
      if (loan.assignedStaffId && String(loan.assignedStaffId) !== String(currentUserId)) {
        res.status(403).json({ 
          success: false, 
          message: 'Forbidden: You are not the assigned verification staff for this loan application' 
        });
        return;
      }
    }

    loan.verification = {
      smartCardNumber: String(smartCardNumber).trim(),
      aadharNumber: String(aadharNumber).trim(),
      voterIdNumber: String(voterIdNumber).trim(),
      panNumber: String(panNumber).trim().toUpperCase(),
      remarks: remarks || '',
      verifiedBy: currentUserId as any,
      verifiedByName: req.user?.name || '',
      verifiedAt: new Date(),
      status: 'SUBMITTED'
    };

    loan.status = 'VERIFIED';
    await loan.save();

    // Sync verified KYC numbers to borrower Customer record
    await Customer.findByIdAndUpdate(loan.customerId, {
      smartCardNumber: String(smartCardNumber).trim(),
      aadharNumber: String(aadharNumber).trim(),
      voterIdNumber: String(voterIdNumber).trim(),
      panNumber: String(panNumber).trim().toUpperCase()
    });

    invalidateDashboardCache(loan.branchId);
    res.json({ 
      success: true, 
      loan, 
      message: 'Field verification submitted successfully. Ready for Manager approval.' 
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Approve Loan (MAIN_ADMIN or BRANCH_MANAGER)
router.post('/:id/approve', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { remarks } = req.body;
    const loan = await Loan.findById(req.params.id);
    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }
    if (!assertOwnBranch(req, res, loan.branchId)) return;

    const approvable = ['SUBMITTED', 'PENDING_VERIFICATION', 'VERIFIED', 'DRAFT'];
    if (!approvable.includes(loan.status)) {
      res.status(400).json({ success: false, message: `Cannot approve loan in ${loan.status} status` });
      return;
    }

    loan.status = 'APPROVED';
    loan.approvedBy = req.user?.id as any;
    loan.approvedAt = new Date();
    loan.approvalRemarks = remarks || `Approved by ${req.user?.name} (${req.user?.role.replace('_', ' ')})`;
    if (loan.verification) {
      loan.verification.status = 'APPROVED';
    }
    await loan.save();
    invalidateDashboardCache(loan.branchId);

    res.json({ success: true, loan, message: 'Loan successfully approved' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Reject Loan (MAIN_ADMIN or BRANCH_MANAGER)
router.post('/:id/reject', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { remarks } = req.body;
    const loan = await Loan.findById(req.params.id);
    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }
    if (!assertOwnBranch(req, res, loan.branchId)) return;

    loan.status = 'REJECTED';
    loan.approvedBy = req.user?.id as any;
    loan.approvedAt = new Date();
    loan.approvalRemarks = remarks || `Rejected by ${req.user?.name} (${req.user?.role.replace('_', ' ')})`;
    await loan.save();
    invalidateDashboardCache(loan.branchId);

    res.json({ success: true, loan, message: 'Loan rejected' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});


// Disburse Loan (Only once APPROVED)
router.post('/:id/disburse', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { disbursementDate = new Date() } = req.body;
    const loan = await Loan.findById(req.params.id).populate('groupId');
    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }
    if (!assertOwnBranch(req, res, loan.branchId)) return;

    if (loan.status !== 'APPROVED') {
      res.status(400).json({ success: false, message: 'Only APPROVED loans can be disbursed' });
      return;
    }

    const group = loan.groupId as any;
    const calc = await calculateLoanSchedule({
      principal: loan.principal,
      productType: loan.productType,
      docCharges: loan.docCharges,
      savingsAmount: loan.savingsAmount,
      tenureWeeks: loan.tenureWeeks,
      frequency: loan.repaymentFrequency,
      monthlyScheduleType: loan.monthlyScheduleType,
      monthlyDayOfMonth: loan.monthlyDayOfMonth,
      monthlyWeekOrdinal: loan.monthlyWeekOrdinal,
      monthlyWeekday: loan.monthlyWeekday,
      startDate: new Date(disbursementDate),
      collectionDay: loan.collectionDay || group.collectionDay
    });

    loan.status = 'ACTIVE';
    loan.disbursedDate = new Date(disbursementDate);
    await loan.save();

    // Generate installments
    await Installment.deleteMany({ loanId: loan._id });
    for (const item of calc.schedule) {
      await Installment.create({
        loanId: loan._id,
        customerId: loan.customerId,
        groupId: loan.groupId,
        branchId: loan.branchId,
        installmentNumber: item.installmentNumber,
        dueDate: item.dueDate,
        expectedAmount: item.expectedAmount,
        allocatedPrincipal: item.allocatedPrincipal,
        allocatedInterest: item.allocatedInterest,
        allocatedSavings: item.allocatedSavings,
        paidAmount: 0,
        balanceAmount: item.expectedAmount,
        status: 'PENDING'
      });
    }

    // Record cashbook transaction for principal disbursed
    await recordCashbookEntry({
      branchId: loan.branchId,
      transactionDate: new Date(disbursementDate),
      type: 'DEBIT',
      category: `${group.name.toUpperCase()} LOAN PAID`,
      amount: loan.principal,
      vNo: loan.loanNumber,
      relatedEntityType: 'LOAN_DISBURSEMENT',
      relatedEntityId: loan._id,
      description: `Loan disbursement of ₹${loan.principal} to customer (${loan.loanNumber})`,
      createdById: req.user?.id
    });

    // Record document charges received as cash inflow
    if (loan.docCharges > 0) {
      await recordCashbookEntry({
        branchId: loan.branchId,
        transactionDate: new Date(disbursementDate),
        type: 'CREDIT',
        category: `${group.name.toUpperCase()} DOCUMENT CHARGE RECEIVED`,
        amount: loan.docCharges,
        vNo: loan.loanNumber,
        relatedEntityType: 'COLLECTION',
        relatedEntityId: loan._id,
        description: `Doc charge received for loan ${loan.loanNumber}`,
        createdById: req.user?.id
      });
    }
    invalidateLedgerCache(loan.branchId, loan.disbursedDate || disbursementDate);

    res.json({ success: true, loan, message: 'Loan successfully disbursed with installment schedule created' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Early settlement discount quote
router.get('/:id/settlement-quote', async (req: Request, res: Response) => {
  try {
    let loan = await Loan.findById(req.params.id);
    if (!loan) {
      const currentStore = tenantContext.getStore();
      const altTenant = currentStore?.isMadathukulam ? 'PL' : 'MD';
      loan = await withTenant(altTenant, async () => Loan.findById(req.params.id));
    }

    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }

    if (
      req.user?.role !== 'MAIN_ADMIN' &&
      req.user?.role !== 'BRANCH_ADMIN' &&
      String((loan.branchId as any)?._id || loan.branchId) !== String(req.user?.branchId)
    ) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }

    const settleDate = req.query.settlementDate ? new Date(String(req.query.settlementDate)) : new Date();
    const quote = calculateEarlySettlement(loan, isNaN(settleDate.getTime()) ? new Date() : settleDate);
    res.json({ success: true, quote });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Execute early settlement
router.post('/:id/settle', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { paymentMethod = 'CASH', referenceNo = '', remarks = '', discountAmount = 0, deductSavings = false, settlementAmount, settlementDate } = req.body;
    let loan = await Loan.findById(req.params.id).populate('groupId');
    if (!loan) {
      const currentStore = tenantContext.getStore();
      const altTenant = currentStore?.isMadathukulam ? 'PL' : 'MD';
      loan = await withTenant(altTenant, async () => Loan.findById(req.params.id).populate('groupId'));
    }

    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }

    if (
      req.user?.role !== 'MAIN_ADMIN' &&
      String((loan.branchId as any)?._id || loan.branchId) !== String(req.user?.branchId)
    ) {
      res.status(403).json({ success: false, message: 'Forbidden: You cannot settle loans outside your assigned branch' });
      return;
    }

    if (loan.status !== 'ACTIVE' && loan.status !== 'OVERDUE') {
      res.status(400).json({ success: false, message: 'Loan is not in active or overdue status' });
      return;
    }

    const quote = calculateEarlySettlement(loan);
    const totalRemaining = quote.outstandingTotal;
    const discount = Math.max(0, parseFloat(String(discountAmount)) || 0);
    const isDeductSavings = deductSavings === true || deductSavings === 'true';
    const savingsAmount = Number(loan.savingsAmount) || 0;

    let calculatedPayoff = Math.max(0, totalRemaining - discount);
    if (isDeductSavings) {
      calculatedPayoff = Math.max(0, calculatedPayoff - savingsAmount);
    }

    const settleAmt = settlementAmount !== undefined && !isNaN(parseFloat(String(settlementAmount)))
      ? Math.max(0, parseFloat(String(settlementAmount)))
      : calculatedPayoff;

    const paymentDate = settlementDate ? new Date(settlementDate) : new Date();
    const loanBranchId = String((loan.branchId as any)?._id || loan.branchId || '');

    const payment = await withTenant(loanBranchId, async () => {
      // Mark remaining installments as fully settled & paid with received amount
      const unpaidInstallments = await Installment.find({
        loanId: loan!._id,
        status: { $ne: 'PAID' }
      }).sort({ installmentNumber: 1 });

      const allocations: any[] = [];
      for (const inst of unpaidInstallments) {
        const due = inst.balanceAmount > 0 ? inst.balanceAmount : inst.expectedAmount;
        inst.paidAmount = inst.expectedAmount;
        inst.balanceAmount = 0;
        inst.status = 'PAID';
        inst.paidDate = paymentDate;
        inst.remarks = remarks ? `Early Settled: ${remarks}` : 'Early Settled / Account Closed';
        await inst.save();

        allocations.push({
          installmentId: inst._id,
          installmentNumber: inst.installmentNumber,
          amount: due,
          principalPortion: inst.allocatedPrincipal || 0,
          interestPortion: inst.allocatedInterest || 0,
          savingsPortion: inst.allocatedSavings || 0
        });
      }

      // Create payment receipt with unique collision-proof number and full allocations
      let createdPayment: any;
      let attempts = 0;
      while (attempts < 5) {
        try {
          const loanBranch = await Branch.findById(loan!.branchId);
          const receiptNumber = await getNextReceiptNumber(loanBranch?.code || 'PL');
          createdPayment = await Payment.create({
            receiptNumber,
            loanId: loan!._id,
            customerId: loan!.customerId,
            groupId: loan!.groupId,
            branchId: loan!.branchId,
            collectorId: req.user?.id,
            paymentDate,
            amount: settleAmt,
            paymentMethod,
            referenceNo,
            remarks: `Early Settlement. Total Due: ₹${totalRemaining}, Discount: ₹${discount}, Savings: ₹${savingsAmount} (${isDeductSavings ? 'Deducted from payoff' : 'Refunded in cash'}). ${remarks}`.trim(),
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

      // Update loan status to SETTLED
      loan!.status = 'SETTLED';
      loan!.totalPaid = Math.max(0, (loan!.totalPayable || 0) - discount);
      loan!.outstandingPrincipal = 0;
      loan!.outstandingInterest = 0;
      loan!.outstandingTotal = 0;
      loan!.earlySettlementDiscount = discount;
      loan!.closedDate = paymentDate;
      await loan!.save();

      // Record cashbook inflow for settlement amount received
      if (settleAmt > 0) {
        await recordCashbookEntry({
          branchId: loan!.branchId,
          transactionDate: paymentDate,
          type: 'CREDIT',
          category: `EARLY LOAN SETTLEMENT - ${(loan!.groupId as any).name}`,
          amount: settleAmt,
          vNo: createdPayment.receiptNumber,
          relatedEntityType: 'SETTLEMENT',
          relatedEntityId: createdPayment._id,
          description: `Settlement receipt ${createdPayment.receiptNumber}. Contractual Bal ₹${totalRemaining}, Discount ₹${discount}`,
          createdById: req.user?.id
        });
      }

      // If savings is returned separately in cash (not deducted from settlement payoff), record cashbook outflow
      if (!isDeductSavings && savingsAmount > 0) {
        await recordCashbookEntry({
          branchId: loan!.branchId,
          transactionDate: paymentDate,
          type: 'DEBIT',
          category: `SAVINGS RETURN REFUND - ${(loan!.groupId as any).name}`,
          amount: savingsAmount,
          vNo: loan!.loanNumber,
          relatedEntityType: 'SETTLEMENT',
          relatedEntityId: loan!._id,
          description: `Savings return refunded to customer upon account closure for loan ${loan!.loanNumber}`,
          createdById: req.user?.id
        });
      }

      invalidateLedgerCache(loan!.branchId, paymentDate);
      return createdPayment;
    });

    res.json({
      success: true,
      message: 'Loan settled successfully',
      loan,
      payment,
      quote: {
        ...quote,
        discountAmount: discount,
        settlementAmount: settleAmt,
        isDeductSavings
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/loans/create-manager-loan - Formal Loan Creation by Manager
router.post('/create-manager-loan', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const {
      customerId,
      customCustomerId,
      customerName,
      customerPhone,
      spouseName,
      area,
      nomineeName,
      nomineeRelationship,
      nomineePhone,
      smartCardNumber,
      aadharNumber,
      voterIdNumber,
      panNumber,
      loanNumber,
      cycle,
      loanCategory = 'REGULAR',
      frequency = 'WEEKLY',
      year = new Date().getFullYear(),
      month = '',
      collectionDay = 'MONDAY',
      loanDate = new Date(),
      selectedPresetCode,
      productType: incomingProductType,
      groupId,
      groupNo,
      groupName,
      loanAmount,
      interest = 0,
      documentCharge = 0,
      savingsAmount = 0,
      noOfWeeks,
      weeksAmountSplit = [],
      status = 'ACTIVE',
      enquiryId,
      monthlyScheduleType = 'DATE_OF_MONTH',
      monthlyDayOfMonth = 5,
      monthlyWeekOrdinal = 2,
      monthlyWeekday = 'FRIDAY'
    } = req.body;

    if (!customerName || !area || !loanAmount || !noOfWeeks) {
      res.status(400).json({
        success: false,
        message: 'Customer Name, Area, Loan Amount, and Tenure Weeks are mandatory.'
      });
      return;
    }

    const branchId = req.user?.role === 'MAIN_ADMIN' && req.body.branchId ? req.body.branchId : req.user?.branchId;
    if (!branchId) {
      res.status(400).json({ success: false, message: 'Branch ID is required.' });
      return;
    }

    // 1. Resolve or Create Customer
    let customer: any = null;
    if (customerId) {
      customer = await Customer.findById(customerId);
    }

    if (!customer) {
      // Find by customCustomerId or name + phone in this branch
      if (customCustomerId) {
        customer = await Customer.findOne({ customerId: customCustomerId, branchId });
      }
      if (!customer && customerPhone) {
        customer = await Customer.findOne({ phone: customerPhone, branchId });
      }
      if (!customer && aadharNumber && String(aadharNumber).trim().length >= 4) {
        customer = await Customer.findOne({ aadharNumber: String(aadharNumber).trim() });
      }
      if (!customer && voterIdNumber && String(voterIdNumber).trim().length >= 3) {
        customer = await Customer.findOne({ voterIdNumber: String(voterIdNumber).trim().toUpperCase() });
      }
      if (!customer && smartCardNumber && String(smartCardNumber).trim().length >= 3) {
        customer = await Customer.findOne({ smartCardNumber: String(smartCardNumber).trim().toUpperCase() });
      }
      if (!customer && panNumber && String(panNumber).trim().length >= 5) {
        customer = await Customer.findOne({ panNumber: String(panNumber).trim().toUpperCase() });
      }
    }

    if (customer) {
      // Update with latest nominee, spouse, KYC, and area details
      customer.name = customerName.trim();
      if (customerPhone) customer.phone = customerPhone.trim();
      if (spouseName) customer.spouseName = spouseName.trim();
      if (area) customer.area = area.trim();
      if (nomineeName) customer.nomineeName = nomineeName.trim();
      if (nomineeRelationship) customer.nomineeRelationship = nomineeRelationship.trim();
      if (nomineePhone) customer.nomineePhone = nomineePhone.trim();
      if (smartCardNumber) customer.smartCardNumber = smartCardNumber.trim();
      if (aadharNumber) customer.aadharNumber = aadharNumber.trim();
      if (voterIdNumber) customer.voterIdNumber = voterIdNumber.trim();
      if (panNumber) customer.panNumber = panNumber.trim().toUpperCase();
      await customer.save();
    } else {
      // Create new customer
      const branch = await Branch.findById(branchId);
      const newCustId = customCustomerId || await getNextCustomerId(branch?.code || 'PL');
      customer = await Customer.create({
        customerId: newCustId,
        name: customerName.trim(),
        phone: customerPhone ? customerPhone.trim() : '',
        spouseName: spouseName ? spouseName.trim() : '',
        nomineeName: nomineeName ? nomineeName.trim() : '',
        nomineeRelationship: nomineeRelationship ? nomineeRelationship.trim() : '',
        nomineePhone: nomineePhone ? nomineePhone.trim() : '',
        smartCardNumber: smartCardNumber ? smartCardNumber.trim() : '',
        aadharNumber: aadharNumber ? aadharNumber.trim() : '',
        voterIdNumber: voterIdNumber ? voterIdNumber.trim() : '',
        panNumber: panNumber ? panNumber.trim().toUpperCase() : '',
        area: area.trim(),
        branchId,
        status: 'ACTIVE'
      });
    }

    // 2. Resolve or Create Group
    let group: any = null;
    if (groupId) {
      group = await Group.findById(groupId);
    }

    const gCode = groupNo ? parseInt(String(groupNo).replace(/[^0-9]/g, '')) || 1 : 1;
    const gName = groupName ? groupName.trim() : `GROUP - ${gCode}`;

    if (!group) {
      group = await Group.findOne({ groupCode: gCode, branchId });
    }

    if (!group) {
      group = await Group.create({
        groupCode: gCode,
        name: gName,
        branchId,
        headCustomerId: customer._id,
        headName: customer.name,
        headPhone: customer.phone || '',
        collectionDay: collectionDay || 'MONDAY',
        area: area.trim(),
        totalMembers: 1,
        cycle: 1,
        status: 'LIVE'
      });
    } else {
      if (!group.headCustomerId && (!group.headName || !group.headName.trim())) {
        group.headCustomerId = customer._id;
        group.headName = customer.name;
        group.headPhone = customer.phone || '';
      }
      group.totalMembers = (group.totalMembers || 0) + 1;
      await group.save();
    }

    // 3. Generate Loan Number (include cycle suffix on Cycle 2+ so repeated loans never collide)
    const branch = await Branch.findById(branchId);
    const bCode = (branch?.code || 'PL').trim().toUpperCase();
    const priorCustomerLoansCount = await Loan.countDocuments({ customerId: customer._id });
    const parsedCycle = cycle !== undefined ? Math.floor(Number(cycle)) : 0;
    const effectiveCycle = parsedCycle >= 1 ? parsedCycle : Math.max(group.cycle || 1, priorCustomerLoansCount + 1);
    const cycleSuffix = effectiveCycle > 1 ? `-C${effectiveCycle}` : '';
    const finalLoanNumber = loanNumber && String(loanNumber).trim()
      ? String(loanNumber).trim().toUpperCase()
      : `ATH-${bCode}-LN-${group.groupCode}-${customer.customerId}${cycleSuffix}`;

    // 4. Calculate Total Payable and Weeks Split
    const principalNum = parseFloat(String(loanAmount));
    const interestNum = parseFloat(String(interest));
    const docChargeNum = parseFloat(String(documentCharge));
    const savingsNum = parseFloat(String(savingsAmount));
    const tenureNum = parseInt(String(noOfWeeks));

    let splitSchedule: any[] = weeksAmountSplit;
    if (!splitSchedule || splitSchedule.length === 0) {
      const preset: any = await LoanTier.findOne({ principal: principalNum, tenureWeeks: tenureNum, isActive: true }).lean();
      if (preset && preset.schedule && preset.schedule.length > 0) {
        splitSchedule = preset.schedule;
      } else {
        const baseP = Math.round(principalNum / tenureNum);
        const baseI = Math.round(interestNum / tenureNum);
        const baseS = Math.round(savingsNum / tenureNum);
        let sumP = 0;
        let sumI = 0;
        let sumS = 0;
        splitSchedule = Array.from({ length: tenureNum }, (_, i) => {
          const isLast = i === tenureNum - 1;
          const p = isLast ? Math.max(0, principalNum - sumP) : baseP;
          const intr = isLast ? Math.max(0, interestNum - sumI) : baseI;
          const sav = isLast ? Math.max(0, savingsNum - sumS) : baseS;
          sumP += p;
          sumI += intr;
          sumS += sav;
          return {
            week: i + 1,
            principal: p,
            interest: intr,
            savings: sav,
            total: p + intr + sav
          };
        });
      }
    }

    const totalPayableNum = splitSchedule.reduce((sum, item) => sum + (parseFloat(item.total) || 0), 0) || (principalNum + interestNum + savingsNum);
    const mgrId = req.user?.id || req.user?._id;
    const mgrName = req.user?.name || req.user?.username || 'Branch Manager';

    // Sync group staff if unassigned
    if (!group.staffId) {
      group.staffId = mgrId as any;
      group.staffName = mgrName;
      await group.save();
    }

    // 5. Resolve Product Tier & Create Formal Loan Document
    let resolvedProductType = 'CUSTOM';
    const presetCandidate = selectedPresetCode || incomingProductType;
    if (presetCandidate && presetCandidate !== 'CUSTOM') {
      // Use the actual configured product code directly
      resolvedProductType = presetCandidate;
    } else {
      // Query configured LoanTier collection in DB for any other tier (including monthly and newly created tiers)
      const matchedTier = await LoanTier.findOne({
        principal: principalNum,
        tenureWeeks: tenureNum,
        frequency: frequency || 'WEEKLY',
        isActive: true
      }).lean();
      if (matchedTier) {
        resolvedProductType = matchedTier.code;
      } else if (principalNum === 20000 && tenureNum === 32) {
        resolvedProductType = 'TIER_20K_32W';
      } else if (principalNum === 25000 && tenureNum === 42) {
        resolvedProductType = 'TIER_25K_42W';
      } else if (principalNum === 30000 && tenureNum === 52) {
        resolvedProductType = 'TIER_30K_52W';
      } else if (principalNum === 30000 && tenureNum === 40) {
        resolvedProductType = 'TIER_30K_40W_BIZ';
      } else {
        resolvedProductType = 'CUSTOM';
      }
    }

    const newLoan = await Loan.create({
      loanNumber: finalLoanNumber,
      customerId: customer._id,
      groupId: group._id,
      branchId,
      cycle: effectiveCycle,
      productType: resolvedProductType,
      principal: principalNum,
      interestRate: principalNum > 0 ? Math.round((interestNum / principalNum) * 100 * 10) / 10 : 0,
      interestAmount: interestNum,
      docCharges: docChargeNum,
      savingsAmount: savingsNum,
      totalPayable: totalPayableNum,
      tenureWeeks: tenureNum,
      repaymentFrequency: frequency || 'WEEKLY',
      disbursedDate: new Date(loanDate),
      status: 'ACTIVE', // Automatically ACTIVE & approved by default
      assignedStaffId: mgrId, // Mapped to manager by default
      assignedStaffName: mgrName,
      assignedAt: new Date(),
      loanCategory,
      year: parseInt(String(year)) || new Date(loanDate).getFullYear(),
      month: month || new Date(loanDate).toLocaleString('default', { month: 'long' }),
      collectionDay: collectionDay || group.collectionDay,
      loanDate: new Date(loanDate),
      groupNo: String(group.groupCode),
      area: area.trim(),
      groupName: group.name,
      customerName: customer.name,
      spouseName: customer.spouseName || '',
      nomineeName: customer.nomineeName || '',
      nomineeRelationship: customer.nomineeRelationship || '',
      customerPhone: customer.phone || '',
      nomineePhone: customer.nomineePhone || '',
      weekSplit: splitSchedule,
      monthlyScheduleType: frequency === 'MONTHLY' ? monthlyScheduleType : undefined,
      monthlyDayOfMonth: frequency === 'MONTHLY' && monthlyScheduleType === 'DATE_OF_MONTH' ? Number(monthlyDayOfMonth) : undefined,
      monthlyWeekOrdinal: frequency === 'MONTHLY' && monthlyScheduleType === 'DAY_OF_WEEK_PATTERN' ? Number(monthlyWeekOrdinal) : undefined,
      monthlyWeekday: frequency === 'MONTHLY' && monthlyScheduleType === 'DAY_OF_WEEK_PATTERN' ? monthlyWeekday : undefined,
      outstandingPrincipal: principalNum,
      outstandingInterest: interestNum,
      outstandingTotal: totalPayableNum,
      totalPaid: 0,
      approvedBy: mgrId,
      approvedAt: new Date()
    });

    // 6. Create Installments in Database: strictly calculate next assigned collection day or monthly schedule
    const effectiveCollectionDay = collectionDay || group.collectionDay || 'MONDAY';

    for (let i = 0; i < splitSchedule.length; i++) {
      const split = splitSchedule[i];
      const wkNum = split.week || (i + 1);
      const dueDate = calculateInstallmentDueDate(
        new Date(loanDate),
        i,
        frequency || 'WEEKLY',
        effectiveCollectionDay,
        monthlyScheduleType,
        monthlyDayOfMonth ? parseInt(String(monthlyDayOfMonth)) : undefined,
        monthlyWeekOrdinal ? parseInt(String(monthlyWeekOrdinal)) : undefined,
        monthlyWeekday
      );

      await Installment.create({
        loanId: newLoan._id,
        customerId: customer._id,
        groupId: group._id,
        branchId,
        installmentNumber: wkNum,
        dueDate,
        expectedAmount: split.total,
        allocatedPrincipal: split.principal || 0,
        allocatedInterest: split.interest || 0,
        allocatedSavings: split.savings || 0,
        paidAmount: 0,
        balanceAmount: split.total,
        status: 'PENDING'
      });
    }

    // 7. Record Cashbook Transactions if disbursed (ACTIVE)
    if (status === 'ACTIVE') {
      await recordCashbookEntry({
        branchId,
        transactionDate: new Date(loanDate),
        type: 'DEBIT',
        category: `${group.name.toUpperCase()} LOAN PAID`,
        amount: principalNum,
        vNo: finalLoanNumber,
        relatedEntityType: 'LOAN_DISBURSEMENT',
        relatedEntityId: newLoan._id,
        description: `Disbursement of ₹${principalNum} to ${customer.name} (${finalLoanNumber})`,
        createdById: req.user?.id || req.user?._id
      });

      if (docChargeNum > 0) {
        await recordCashbookEntry({
          branchId,
          transactionDate: new Date(loanDate),
          type: 'CREDIT',
          category: `${group.name.toUpperCase()} DOCUMENT CHARGE RECEIVED`,
          amount: docChargeNum,
          vNo: finalLoanNumber,
          relatedEntityType: 'COLLECTION',
          relatedEntityId: newLoan._id,
          description: `Document charge of ₹${docChargeNum} for ${finalLoanNumber}`,
          createdById: req.user?.id || req.user?._id
        });
      }
      invalidateLedgerCache(branchId, newLoan.disbursedDate || loanDate);
    }

    // 8. Ensure customer is associated with this group and marked ACTIVE
    customer.activeGroupId = group._id;
    customer.status = 'ACTIVE';
    await customer.save();

    // 9. Update group member count
    const uniqueCustomersInGroup = await Loan.find({ groupId: group._id, status: { $in: ['ACTIVE', 'OVERDUE'] } }).distinct('customerId');
    group.totalMembers = uniqueCustomersInGroup.length;
    await group.save();

    // 10. If linked to an Enquiry, mark it as APPROVED & CONVERTED
    if (enquiryId) {
      await Enquiry.findByIdAndUpdate(enquiryId, {
        status: 'APPROVED',
        convertedToLoanId: newLoan._id,
        managerRemarks: `Converted to formal loan ${finalLoanNumber}`
      });
    }

    res.status(201).json({
      success: true,
      loan: newLoan,
      message: `Formal Loan ${finalLoanNumber} created successfully with ${splitSchedule.length} installment schedules.`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
