import { Router, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Customer } from '../models/Customer';
import { Loan } from '../models/Loan';
import { Installment } from '../models/Installment';
import { Group } from '../models/Group';
import { Payment } from '../models/Payment';
import { Branch } from '../models/Branch';
import { FollowUp } from '../models/FollowUp';
import { CashTransaction } from '../models/CashTransaction';
import { withTenant } from '../config/tenantContext';
import { attachBranchRef, findTenantForId, mapAcrossBranches, resolveScopedBranchId } from '../utils/branchScope';
import { authenticate } from '../middleware/auth';
import { assertOwnBranch, enforceBranchScope, requirePageAccess, requireRole } from '../middleware/roles';
import { parseExcelDate } from '../utils/dateUtils';
import { getNextReceiptNumber } from '../services/receiptService';
import { invalidateLedgerCache } from './cashbookRoutes';
import { invalidateDashboardCache } from './dashboardRoutes';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);
router.use(requirePageAccess('master-data'));

// Overall Database Stats
router.get('/stats', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { branchId } = req.query;
    const query: any = {};
    if (req.user?.role !== 'MAIN_ADMIN' && req.user?.role !== 'BRANCH_ADMIN') {
      query.branchId = req.user?.branchId;
    } else if (branchId && branchId !== 'ALL' && branchId !== 'undefined' && branchId !== 'null' && branchId !== '') {
      query.branchId = branchId;
    }

    const fetchBranchStats = async (bQuery: any) => {
      const [
        totalCustomers,
        activeCustomers,
        totalLoans,
        activeLoans,
        closedLoans,
        settledLoans,
        totalGroups,
        totalInstallments,
        totalPayments,
        totalCashTransactions
      ] = await Promise.all([
        Customer.countDocuments(bQuery),
        Customer.countDocuments({ ...bQuery, status: 'ACTIVE' }),
        Loan.countDocuments(bQuery),
        Loan.countDocuments({ ...bQuery, status: { $in: ['ACTIVE', 'OVERDUE'] } }),
        Loan.countDocuments({ ...bQuery, status: 'CLOSED' }),
        Loan.countDocuments({ ...bQuery, status: 'SETTLED' }),
        Group.countDocuments(bQuery),
        Installment.countDocuments(bQuery.branchId ? { branchId: bQuery.branchId } : {}),
        Payment.countDocuments(bQuery.branchId ? { branchId: bQuery.branchId } : {}),
        CashTransaction.countDocuments(bQuery.branchId ? { branchId: bQuery.branchId } : {})
      ]);

      const disbursedStatuses = ['DISBURSED', 'ACTIVE', 'OVERDUE', 'CLOSED', 'SETTLED', 'BAD_DEBT'];
      const matchStage = [{
        $match: {
          status: { $in: disbursedStatuses },
          ...(bQuery.branchId ? { branchId: new mongoose.Types.ObjectId(String(bQuery.branchId)) } : {})
        }
      }];
      const loanAgg = await Loan.aggregate([
        ...matchStage,
        {
          $group: {
            _id: null,
            totalPrincipal: { $sum: '$principal' },
            totalContractual: { $sum: '$totalPayable' },
            totalPaid: { $sum: '$totalPaid' },
            totalOutstanding: { $sum: '$outstandingTotal' }
          }
        }
      ]);

      const fin = loanAgg[0] || {
        totalPrincipal: 0,
        totalContractual: 0,
        totalPaid: 0,
        totalOutstanding: 0
      };

      return {
        totalCustomers,
        activeCustomers,
        totalLoans,
        activeLoans,
        closedLoans,
        settledLoans,
        totalGroups,
        totalInstallments,
        totalPayments,
        totalCashTransactions,
        financials: fin
      };
    };

    let statsData: any;
    if (query.branchId) {
      statsData = await withTenant(String(query.branchId), () => fetchBranchStats(query));
    } else {
      const [plStats, mdStats] = await Promise.all([
        withTenant('PL', () => fetchBranchStats({})),
        withTenant('MD', () => fetchBranchStats({}))
      ]);
      statsData = {
        totalCustomers: plStats.totalCustomers + mdStats.totalCustomers,
        activeCustomers: plStats.activeCustomers + mdStats.activeCustomers,
        totalLoans: plStats.totalLoans + mdStats.totalLoans,
        activeLoans: plStats.activeLoans + mdStats.activeLoans,
        closedLoans: plStats.closedLoans + mdStats.closedLoans,
        settledLoans: plStats.settledLoans + mdStats.settledLoans,
        totalGroups: plStats.totalGroups + mdStats.totalGroups,
        totalInstallments: plStats.totalInstallments + mdStats.totalInstallments,
        totalPayments: plStats.totalPayments + mdStats.totalPayments,
        totalCashTransactions: plStats.totalCashTransactions + mdStats.totalCashTransactions,
        financials: {
          totalPrincipal: plStats.financials.totalPrincipal + mdStats.financials.totalPrincipal,
          totalContractual: plStats.financials.totalContractual + mdStats.financials.totalContractual,
          totalPaid: plStats.financials.totalPaid + mdStats.financials.totalPaid,
          totalOutstanding: plStats.financials.totalOutstanding + mdStats.financials.totalOutstanding
        }
      };
    }

    res.json({
      success: true,
      stats: {
        customers: { total: statsData.totalCustomers, active: statsData.activeCustomers },
        loans: {
          total: statsData.totalLoans,
          active: statsData.activeLoans,
          closed: statsData.closedLoans,
          settled: statsData.settledLoans,
          ...statsData.financials
        },
        groups: statsData.totalGroups,
        installments: statsData.totalInstallments,
        payments: statsData.totalPayments,
        cashTransactions: statsData.totalCashTransactions
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ================= CUSTOMERS MASTER =================

router.get('/customers', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { search, area, status, branchId, page = 1, limit = 50, sortBy = 'id_asc' } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);
    const baseQuery: any = {};

    if (area && area !== 'ALL') baseQuery.area = area;
    if (status) baseQuery.status = status;

    if (search) {
      const searchRegex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      baseQuery.$or = [
        { name: searchRegex },
        { phone: searchRegex },
        { customerId: searchRegex },
        { area: searchRegex }
      ];
    }

    const p = Math.max(1, parseInt(String(page)) || 1);
    const l = limit === 'all' || limit === 'ALL' || limit === '0' ? 5000 : (parseInt(String(limit)) || 50);
    const skip = (p - 1) * l;
    const isConsolidated = !targetBranchId;

    let sortObj: any = { customerId: 1 };
    if (sortBy === 'id_desc') sortObj = { customerId: -1 };
    else if (sortBy === 'name_asc') sortObj = { name: 1 };
    else if (sortBy === 'name_desc') sortObj = { name: -1 };
    else if (sortBy === 'newest') sortObj = { createdAt: -1 };

    const perBranch = await mapAcrossBranches(targetBranchId, async (branch) => {
      const query: any = { ...baseQuery };
      if (branch._id) query.branchId = branch._id;
      const total = await Customer.countDocuments(query);
      const customers = await Customer.find(query)
        .populate('branchId', 'name code')
        .populate('activeGroupId', 'name collectionDay groupCode')
        .sort(sortObj)
        .skip(isConsolidated ? 0 : skip)
        .limit(isConsolidated ? skip + l : l)
        .lean();

      const custIds = customers.map(c => c._id);
      const allLoans = custIds.length > 0
        ? await Loan.find({ customerId: { $in: custIds } })
            .select('customerId loanNumber principal totalPayable totalPaid outstandingTotal status cycle')
            .lean()
        : [];

      const loanMap = new Map();
      for (const ln of allLoans) {
        const cId = String(ln.customerId);
        if (!loanMap.has(cId)) loanMap.set(cId, []);
        loanMap.get(cId).push(ln);
      }

      return {
        total,
        customers: customers.map(c => ({
          ...attachBranchRef(c, branch),
          loans: loanMap.get(String(c._id)) || []
        }))
      };
    });

    const total = perBranch.reduce((s, r) => s + r.total, 0);
    let enhanced = perBranch.flatMap(r => r.customers);
    if (perBranch.length > 1) {
      enhanced.sort((a: any, b: any) => {
        if (sortBy === 'id_desc') return String(b.customerId || '').localeCompare(String(a.customerId || ''));
        if (sortBy === 'name_asc') return String(a.name || '').localeCompare(String(b.name || ''));
        if (sortBy === 'name_desc') return String(b.name || '').localeCompare(String(a.name || ''));
        if (sortBy === 'newest') return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
        return String(a.customerId || '').localeCompare(String(b.customerId || ''));
      });
      enhanced = enhanced.slice(skip, skip + l);
    }

    res.json({
      success: true,
      customers: enhanced,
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

router.put('/customers/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      res.status(404).json({ success: false, message: 'Customer not found' });
      return;
    }
    if (!assertOwnBranch(req, res, customer.branchId)) return;

    const updatableFields = [
      'name', 'phone', 'spouseName', 'nomineeName', 'nomineeRelationship',
      'nomineePhone', 'address', 'area', 'smartCardNumber', 'aadharNumber',
      'voterIdNumber', 'panNumber', 'status', 'activeGroupId', 'notes'
    ];

    for (const f of updatableFields) {
      if (req.body[f] !== undefined) {
        (customer as any)[f] = req.body[f];
      }
    }

    await customer.save();
    invalidateDashboardCache(customer.branchId);
    res.json({ success: true, customer, message: 'Customer profile updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Merge 2 specific customer profiles
router.post('/customers/merge', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { sourceCustomerId, targetCustomerId } = req.body;
    if (!sourceCustomerId || !targetCustomerId) {
      res.status(400).json({ success: false, message: 'Source and Target Customer IDs are required' });
      return;
    }

    if (String(sourceCustomerId) === String(targetCustomerId)) {
      res.status(400).json({ success: false, message: 'Source and target customers cannot be the same' });
      return;
    }

    const source = await Customer.findById(sourceCustomerId);
    const target = await Customer.findById(targetCustomerId);

    if (!source || !target) {
      res.status(404).json({ success: false, message: 'Source or Target customer not found' });
      return;
    }
    if (!assertOwnBranch(req, res, source.branchId) || !assertOwnBranch(req, res, target.branchId)) return;

    // Merge missing details into target
    const mergeFields = ['phone', 'nomineePhone', 'address', 'area', 'aadharNumber', 'smartCardNumber', 'voterIdNumber', 'panNumber'];
    for (const f of mergeFields) {
      if (!(target as any)[f] && (source as any)[f]) {
        (target as any)[f] = (source as any)[f];
      }
    }

    // Re-point all loans from source to target
    await Loan.updateMany({ customerId: source._id }, { $set: { customerId: target._id } });

    // Re-sequence cycle numbers on target
    const allTargetLoans = await Loan.find({ customerId: target._id }).sort({ createdAt: 1, issueDate: 1 });
    let activeGrp = target.activeGroupId;
    for (let i = 0; i < allTargetLoans.length; i++) {
      allTargetLoans[i].cycle = i + 1;
      (allTargetLoans[i] as any).cycleNumber = i + 1;
      await allTargetLoans[i].save();
      if (allTargetLoans[i].status === 'ACTIVE' || allTargetLoans[i].status === 'OVERDUE') {
        activeGrp = allTargetLoans[i].groupId;
      }
    }

    if (activeGrp) target.activeGroupId = activeGrp;
    await target.save();

    // Delete source customer
    await Customer.findByIdAndDelete(source._id);
    invalidateDashboardCache(target.branchId);

    res.json({
      success: true,
      message: `Successfully merged customer ${source.name} (${source.customerId}) into ${target.name} (${target.customerId}). All loans consolidated.`,
      targetCustomer: target
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Auto-deduplicate all customers
router.post('/customers/auto-deduplicate', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const dedupFilter: any = {};
    if (req.user?.role !== 'MAIN_ADMIN') {
      dedupFilter.branchId = req.user?.branchId;
    } else if (req.body?.branchId && req.body.branchId !== 'ALL') {
      dedupFilter.branchId = req.body.branchId;
    }
    const allCusts = await Customer.find(dedupFilter).sort({ customerId: 1 }).lean();
    const groupsMap = new Map<string, any[]>();

    for (const c of allCusts) {
      const rawPhone = (c.phone || '').trim().replace(/[^0-9]/g, '');
      let key = '';
      if (rawPhone.length >= 10) {
        key = 'PHONE:' + rawPhone.slice(-10);
      } else {
        const cleanName = (c.name || '').trim().toUpperCase().replace(/\s*-\s*HEAD/, '').replace(/[^A-Z]/g, '');
        const cleanArea = (c.area || '').trim().toUpperCase().replace(/[^A-Z]/g, '');
        if (cleanName && cleanArea) {
          key = `NAME_AREA:${cleanName}_${cleanArea}`;
        } else {
          key = `ID:${c._id}`;
        }
      }

      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key)!.push(c);
    }

    let mergedCount = 0;
    let remappedLoans = 0;

    for (const [key, list] of groupsMap.entries()) {
      if (list.length > 1) {
        const primary = list[0];
        const secondaries = list.slice(1);
        const secIds = secondaries.map(s => s._id);

        const updateFields: any = {};
        for (const sec of secondaries) {
          if (!primary.phone && sec.phone) updateFields.phone = sec.phone;
          if (!primary.nomineePhone && sec.nomineePhone) updateFields.nomineePhone = sec.nomineePhone;
          if (!primary.address && sec.address) updateFields.address = sec.address;
          if (!primary.area && sec.area) updateFields.area = sec.area;
          if (!primary.aadharNumber && sec.aadharNumber) updateFields.aadharNumber = sec.aadharNumber;
          if (!primary.smartCardNumber && sec.smartCardNumber) updateFields.smartCardNumber = sec.smartCardNumber;
        }

        const loans = await Loan.find({ customerId: { $in: secIds } });
        for (const ln of loans) {
          ln.customerId = primary._id;
          await ln.save();
          remappedLoans++;
        }

        const targetLoans = await Loan.find({ customerId: primary._id }).sort({ createdAt: 1, issueDate: 1 });
        let activeGrp = primary.activeGroupId;
        for (let i = 0; i < targetLoans.length; i++) {
          targetLoans[i].cycle = i + 1;
          (targetLoans[i] as any).cycleNumber = i + 1;
          await targetLoans[i].save();
          if (targetLoans[i].status === 'ACTIVE' || targetLoans[i].status === 'OVERDUE') {
            activeGrp = targetLoans[i].groupId;
          }
        }

        if (activeGrp) updateFields.activeGroupId = activeGrp;
        if (Object.keys(updateFields).length > 0) {
          await Customer.findByIdAndUpdate(primary._id, updateFields);
        }

        await Customer.deleteMany({ _id: { $in: secIds } });
        mergedCount += secondaries.length;
      }
    }

    const remainingTotal = await Customer.countDocuments();
    invalidateDashboardCache(dedupFilter.branchId);
    res.json({
      success: true,
      message: `Deduplication complete. Consolidated ${mergedCount} duplicate profiles. Remapped ${remappedLoans} loans. Total unique borrowers: ${remainingTotal}.`,
      mergedCount,
      remappedLoans,
      remainingTotal
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ================= LOANS MASTER =================

router.get('/loans', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { search, groupId, routeDay, status, branchId, page = 1, limit = 50 } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);
    const baseQuery: any = {};

    if (groupId) baseQuery.groupId = groupId;
    if (status && status !== 'ALL') baseQuery.status = status;
    if (routeDay && routeDay !== 'ALL') baseQuery.collectionDay = routeDay;

    if (search) {
      const searchRegex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      baseQuery.$or = [
        { loanNumber: searchRegex },
        { customerName: searchRegex },
        { customerPhone: searchRegex },
        { area: searchRegex }
      ];
    }

    const p = Math.max(1, parseInt(String(page)) || 1);
    const l = limit === 'all' || limit === 'ALL' || limit === '0' ? 5000 : (parseInt(String(limit)) || 50);
    const skip = (p - 1) * l;
    const isConsolidated = !targetBranchId;

    const perBranch = await mapAcrossBranches(targetBranchId, async (branch) => {
      const query: any = { ...baseQuery };
      if (branch._id) query.branchId = branch._id;
      const total = await Loan.countDocuments(query);
      const loans = await Loan.find(query)
        .populate('customerId', 'customerId name phone area')
        .populate('groupId', 'name groupCode collectionDay area')
        .populate('branchId', 'name code')
        .sort({ createdAt: -1 })
        .skip(isConsolidated ? 0 : skip)
        .limit(isConsolidated ? skip + l : l)
        .lean();
      return { total, loans: loans.map((ln: any) => attachBranchRef(ln, branch)) };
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

router.put('/loans/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const loan = await Loan.findById(req.params.id);
    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }
    if ((req.user?.role === 'BRANCH_MANAGER' || req.user?.role === 'COLLECTION_STAFF') && String((loan.branchId as any)?._id || loan.branchId) !== String(req.user?.branchId)) {
      res.status(403).json({ success: false, message: 'Forbidden: You cannot view records outside your assigned branch' });
      return;
    }
    if (!assertOwnBranch(req, res, loan.branchId)) return;

    const oldDisbursedDate = loan.disbursedDate;
    const fields = [
      'loanNumber', 'principal', 'interestAmount', 'docCharges', 'savingsAmount',
      'totalPayable', 'outstandingTotal', 'totalPaid', 'tenureWeeks', 'status',
      'cycle', 'collectionDay', 'assignedStaffName', 'notes'
    ];

    for (const f of fields) {
      if (req.body[f] !== undefined) {
        (loan as any)[f] = req.body[f];
      }
    }
    if (req.body.disbursedDate) {
      loan.disbursedDate = parseExcelDate(req.body.disbursedDate);
    }

    await loan.save();

    const earlierLoanDate = oldDisbursedDate && loan.disbursedDate
      ? (new Date(oldDisbursedDate) < new Date(loan.disbursedDate) ? oldDisbursedDate : loan.disbursedDate)
      : (loan.disbursedDate || oldDisbursedDate || loan.createdAt);
    invalidateLedgerCache(loan.branchId, earlierLoanDate);

    res.json({ success: true, loan, message: 'Loan account updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ================= INSTALLMENTS & SCHEDULE EDITOR =================

router.get('/loans/:id/installments', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    let loan = await Loan.findById(req.params.id)
      .populate('customerId', 'customerId name phone')
      .populate('groupId', 'name groupCode collectionDay');

    let resolvedTenant: 'PL' | 'MD' | null = null;
    if (!loan) {
      const found = await findTenantForId(() =>
        Loan.findById(req.params.id)
          .populate('customerId', 'customerId name phone')
          .populate('groupId', 'name groupCode collectionDay')
      );
      if (found) {
        loan = found.doc;
        resolvedTenant = found.tenant;
      }
    }

    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }
    if ((req.user?.role === 'BRANCH_MANAGER' || req.user?.role === 'COLLECTION_STAFF') && String((loan.branchId as any)?._id || loan.branchId) !== String(req.user?.branchId)) {
      res.status(403).json({ success: false, message: 'Forbidden: You cannot view records outside your assigned branch' });
      return;
    }

    const tenantKey = resolvedTenant || String((loan.branchId as any)?._id || loan.branchId || 'PL');
    const { rawInstallments, payments } = await withTenant(tenantKey, async () => {
      const insts = await Installment.find({ loanId: loan!._id })
        .sort({ installmentNumber: 1 })
        .lean();
      const pymts = await Payment.find({
        loanId: loan!._id,
        isReversed: { $ne: true }
      }).sort({ paymentDate: 1, createdAt: 1 }).lean();
      return { rawInstallments: insts, payments: pymts };
    });

    const installments = rawInstallments.map((ins: any) => {
      const matchedPayments = payments.filter((p: any) =>
        p.allocations?.some((a: any) =>
          (a.installmentId && String(a.installmentId) === String(ins._id)) ||
          a.installmentNumber === ins.installmentNumber
        )
      ).map((p: any) => {
        const alloc = p.allocations?.find((a: any) =>
          (a.installmentId && String(a.installmentId) === String(ins._id)) ||
          a.installmentNumber === ins.installmentNumber
        );
        return {
          _id: p._id,
          receiptNumber: p.receiptNumber,
          paymentDate: p.paymentDate,
          amount: alloc?.amount || p.amount,
          principalPortion: alloc?.principalPortion || 0,
          interestPortion: alloc?.interestPortion || 0,
          savingsPortion: alloc?.savingsPortion || 0,
          paymentMethod: p.paymentMethod || 'CASH',
          remarks: p.remarks || ''
        };
      });

      return {
        ...ins,
        paidDate: ins.paidDate || (matchedPayments.length > 0 ? matchedPayments[matchedPayments.length - 1].paymentDate : (ins.paidAmount > 0 ? ins.dueDate : null)),
        payments: matchedPayments
      };
    });

    res.json({
      success: true,
      loan,
      installments
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ================= PAYMENTS & RECEIPTS MASTER =================

// Get paginated collection payments
router.get('/payments', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { search, paymentMethod, isReversed, branchId, startDate, endDate, page = 1, limit = 50, sortBy = 'date_desc' } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);
    const baseQuery: any = {};

    if (paymentMethod && paymentMethod !== 'ALL') baseQuery.paymentMethod = paymentMethod;
    if (isReversed !== undefined && isReversed !== 'ALL') baseQuery.isReversed = isReversed === 'true';

    if (startDate || endDate) {
      baseQuery.paymentDate = {};
      if (startDate) baseQuery.paymentDate.$gte = new Date(`${String(startDate)}T00:00:00.000Z`);
      if (endDate) baseQuery.paymentDate.$lte = new Date(`${String(endDate)}T23:59:59.999Z`);
    }

    const p = Math.max(1, parseInt(String(page)) || 1);
    const l = limit === 'all' || limit === 'ALL' || limit === '0' ? 5000 : (parseInt(String(limit)) || 50);
    const skip = (p - 1) * l;
    const isConsolidated = !targetBranchId;

    let sortObj: any = { paymentDate: -1, createdAt: -1 };
    if (sortBy === 'date_asc') sortObj = { paymentDate: 1, createdAt: 1 };
    else if (sortBy === 'amount_desc') sortObj = { amount: -1 };
    else if (sortBy === 'amount_asc') sortObj = { amount: 1 };
    else if (sortBy === 'receipt_asc') sortObj = { receiptNumber: 1 };
    else if (sortBy === 'receipt_desc') sortObj = { receiptNumber: -1 };

    const perBranch = await mapAcrossBranches(targetBranchId, async (branch) => {
      const query: any = { ...baseQuery };
      if (branch._id) query.branchId = branch._id;

      if (search) {
        const searchRegex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const [matchedCusts, matchedLoans, matchedGroups] = await Promise.all([
          Customer.find({ $or: [{ name: searchRegex }, { phone: searchRegex }] }).select('_id').lean(),
          Loan.find({ loanNumber: searchRegex }).select('_id').lean(),
          Group.find({ name: searchRegex }).select('_id').lean()
        ]);

        query.$or = [
          { receiptNumber: searchRegex },
          { referenceNo: searchRegex },
          { remarks: searchRegex },
          { customerId: { $in: matchedCusts.map(c => c._id) } },
          { loanId: { $in: matchedLoans.map(ln => ln._id) } },
          { groupId: { $in: matchedGroups.map(g => g._id) } }
        ];
      }

      const total = await Payment.countDocuments(query);
      const payments = await Payment.find(query)
        .populate('branchId', 'name code')
        .populate('customerId', 'name phone customerId')
        .populate('groupId', 'name groupCode collectionDay dayOfWeek')
        .populate('loanId', 'loanNumber principal totalPayable')
        .populate('collectorId', 'name')
        .sort(sortObj)
        .skip(isConsolidated ? 0 : skip)
        .limit(isConsolidated ? skip + l : l)
        .lean();

      return { total, payments: payments.map((pm: any) => attachBranchRef(pm, branch)) };
    });

    const total = perBranch.reduce((s, r) => s + r.total, 0);
    let payments = perBranch.flatMap(r => r.payments);
    if (perBranch.length > 1) {
      payments.sort((a: any, b: any) => {
        if (sortBy === 'date_asc') return new Date(a.paymentDate || 0).getTime() - new Date(b.paymentDate || 0).getTime();
        if (sortBy === 'amount_desc') return (b.amount || 0) - (a.amount || 0);
        if (sortBy === 'amount_asc') return (a.amount || 0) - (b.amount || 0);
        if (sortBy === 'receipt_asc') return String(a.receiptNumber || '').localeCompare(String(b.receiptNumber || ''));
        if (sortBy === 'receipt_desc') return String(b.receiptNumber || '').localeCompare(String(a.receiptNumber || ''));
        return new Date(b.paymentDate || 0).getTime() - new Date(a.paymentDate || 0).getTime();
      });
      payments = payments.slice(skip, skip + l);
    }

    res.json({
      success: true,
      payments,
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

// Update specific payment receipt inline
router.put('/payments/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const payment = await Payment.findById(req.params.id);
    if (!payment) {
      res.status(404).json({ success: false, message: 'Payment receipt not found' });
      return;
    }
    if (!assertOwnBranch(req, res, payment.branchId)) return;

    const oldAmount = payment.amount || 0;
    const oldReceiptNumber = payment.receiptNumber;
    const oldPaymentDate = payment.paymentDate;
    const { receiptNumber, paymentDate, amount, paymentMethod, remarks, referenceNo } = req.body;
    if (receiptNumber) {
      payment.receiptNumber = String(receiptNumber).trim().toUpperCase();
    }
    if (paymentDate) {
      payment.paymentDate = parseExcelDate(paymentDate);
    }
    if (amount !== undefined) {
      payment.amount = Number(amount);
      if (payment.allocations && payment.allocations.length === 1) {
        payment.allocations[0].amount = Number(amount);
      }
    }
    if (paymentMethod) {
      payment.paymentMethod = paymentMethod;
    }
    if (remarks !== undefined) {
      payment.remarks = remarks;
    }
    if (referenceNo !== undefined) {
      payment.referenceNo = referenceNo;
    }

    await payment.save();

    // If linked to an installment, also update installment's paidDate and paidAmount
    if (payment.allocations && payment.allocations.length > 0) {
      for (const a of payment.allocations) {
        if (a.installmentId) {
          const inst = await Installment.findById(a.installmentId);
          if (inst) {
            inst.paidDate = payment.paymentDate;
            if (payment.allocations.length === 1 && amount !== undefined) {
              inst.paidAmount = Number(amount);
              inst.balanceAmount = Math.max(0, (inst.expectedAmount || 0) - inst.paidAmount);
              inst.status = inst.paidAmount >= inst.expectedAmount && inst.expectedAmount > 0
                ? 'PAID'
                : (inst.paidAmount > 0 ? 'PARTIAL' : 'PENDING');
            }
            await inst.save();
          }
        }
      }
    }

    // Recompute parent loan totals if amount changed
    const amountDelta = (payment.amount || 0) - oldAmount;
    if (payment.loanId && amountDelta !== 0) {
      const loan = await Loan.findById(payment.loanId);
      if (loan) {
        loan.totalPaid = Math.max(0, (loan.totalPaid || 0) + amountDelta);
        loan.outstandingTotal = Math.max(0, Math.min(loan.totalPayable || Infinity, (loan.outstandingTotal || 0) - amountDelta));
        if (loan.outstandingTotal <= 0 && loan.status === 'ACTIVE') {
          loan.status = 'CLOSED';
        } else if (loan.outstandingTotal > 0 && loan.status === 'CLOSED') {
          loan.status = 'ACTIVE';
          loan.closedDate = null as any;
        }
        await loan.save();
      }
    }

    // Keep linked CashTransaction synced
    await CashTransaction.updateMany(
      {
        $or: [
          { relatedEntityId: payment._id },
          { vNo: oldReceiptNumber }
        ]
      },
      {
        $set: {
          vNo: payment.receiptNumber,
          transactionDate: payment.paymentDate,
          amount: payment.amount,
          accountType: payment.paymentMethod === 'CASH' ? 'CASH' : 'BANK'
        }
      }
    );

    const earlierPayDate = oldPaymentDate && payment.paymentDate
      ? (new Date(oldPaymentDate) < new Date(payment.paymentDate) ? oldPaymentDate : payment.paymentDate)
      : (payment.paymentDate || oldPaymentDate);
    invalidateLedgerCache(payment.branchId, earlierPayDate);

    res.json({
      success: true,
      message: `Payment receipt ${payment.receiptNumber} successfully updated`,
      payment
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete specific payment receipt and clean up ledger & installment
router.delete('/payments/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const payment = await Payment.findById(req.params.id);
    if (!payment) {
      res.status(404).json({ success: false, message: 'Payment receipt not found' });
      return;
    }
    if (!assertOwnBranch(req, res, payment.branchId)) return;

    const branchId = payment.branchId;

    // 1. Revert any linked installment
    if (payment.allocations && payment.allocations.length > 0) {
      for (const a of payment.allocations) {
        if (a.installmentId) {
          const inst = await Installment.findById(a.installmentId);
          if (inst) {
            inst.paidAmount = Math.max(0, (inst.paidAmount || 0) - (a.amount || 0));
            inst.balanceAmount = Math.max(0, (inst.expectedAmount || 0) - inst.paidAmount);
            if (inst.paidAmount === 0) {
              inst.status = 'PENDING';
              inst.paidDate = null as any;
            } else if (inst.paidAmount < inst.expectedAmount) {
              inst.status = 'PARTIAL';
            }
            await inst.save();
          }
        }
      }
    }

    // 2. Revert parent loan outstanding and totalPaid
    if (payment.loanId) {
      const loan = await Loan.findById(payment.loanId);
      if (loan) {
        loan.totalPaid = Math.max(0, (loan.totalPaid || 0) - (payment.amount || 0));
        loan.outstandingTotal = Math.min(loan.totalPayable, (loan.outstandingTotal || 0) + (payment.amount || 0));
        if (loan.status === 'CLOSED' || loan.status === 'SETTLED') {
          loan.status = 'ACTIVE';
          loan.closedDate = null as any;
        }
        await loan.save();
      }
    }

    // 3. Remove linked cashbook transaction if present
    await CashTransaction.deleteMany({
      $or: [
        { relatedEntityId: payment._id },
        { vNo: payment.receiptNumber },
        { description: { $regex: payment.receiptNumber, $options: 'i' } }
      ]
    });

    // 4. Delete the payment document
    await Payment.findByIdAndDelete(payment._id);

    invalidateLedgerCache(branchId, payment.paymentDate);

    res.json({ success: true, message: 'Payment receipt deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ================= CASHBOOK JOURNAL TRANSACTIONS MASTER =================

// Get paginated cashbook journal entries
router.get('/cash-transactions', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { search, type, accountType, relatedEntityType, branchId, startDate, endDate, page = 1, limit = 50, sortBy = 'date_desc' } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);
    const baseQuery: any = {};

    if (type && type !== 'ALL') baseQuery.type = type;
    if (accountType && accountType !== 'ALL') baseQuery.accountType = accountType;
    if (relatedEntityType && relatedEntityType !== 'ALL') baseQuery.relatedEntityType = relatedEntityType;

    if (startDate || endDate) {
      baseQuery.transactionDate = {};
      if (startDate) baseQuery.transactionDate.$gte = new Date(`${String(startDate)}T00:00:00.000Z`);
      if (endDate) baseQuery.transactionDate.$lte = new Date(`${String(endDate)}T23:59:59.999Z`);
    }

    if (search) {
      const searchRegex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      baseQuery.$or = [
        { vNo: searchRegex },
        { category: searchRegex },
        { description: searchRegex },
        { relatedEntityType: searchRegex }
      ];
    }

    const p = Math.max(1, parseInt(String(page)) || 1);
    const l = limit === 'all' || limit === 'ALL' || limit === '0' ? 5000 : (parseInt(String(limit)) || 50);
    const skip = (p - 1) * l;
    const isConsolidated = !targetBranchId;

    let sortObj: any = { transactionDate: -1, createdAt: -1 };
    if (sortBy === 'date_asc') sortObj = { transactionDate: 1, createdAt: 1 };
    else if (sortBy === 'amount_desc') sortObj = { amount: -1 };
    else if (sortBy === 'amount_asc') sortObj = { amount: 1 };
    else if (sortBy === 'vno_asc') sortObj = { vNo: 1 };

    const perBranch = await mapAcrossBranches(targetBranchId, async (branch) => {
      const query: any = { ...baseQuery };
      if (branch._id) query.branchId = branch._id;
      const total = await CashTransaction.countDocuments(query);
      const rawTransactions = await CashTransaction.find(query)
        .populate('branchId', 'name code')
        .populate('createdById', 'name username')
        .sort(sortObj)
        .skip(isConsolidated ? 0 : skip)
        .limit(isConsolidated ? skip + l : l)
        .lean();

      const txs = rawTransactions.map((t: any) => {
        let vNo = t.vNo ? String(t.vNo).trim() : '';
        if (!vNo && t.description) {
          const match = t.description.match(/(ATH-[A-Z0-9-]+|RCP-[A-Z0-9-]+|PTS-[0-9]+|PTR-[0-9]+|VCH-[A-Z0-9-]+)/i);
          if (match && match[1]) {
            vNo = match[1].trim();
          }
        }
        return {
          ...attachBranchRef(t, branch),
          vNo: vNo || '-'
        };
      });
      return { total, transactions: txs };
    });

    const total = perBranch.reduce((s, r) => s + r.total, 0);
    let transactions = perBranch.flatMap(r => r.transactions);
    if (perBranch.length > 1) {
      transactions.sort((a: any, b: any) => {
        if (sortBy === 'date_asc') return new Date(a.transactionDate || 0).getTime() - new Date(b.transactionDate || 0).getTime();
        if (sortBy === 'amount_desc') return (b.amount || 0) - (a.amount || 0);
        if (sortBy === 'amount_asc') return (a.amount || 0) - (b.amount || 0);
        if (sortBy === 'vno_asc') return String(a.vNo || '').localeCompare(String(b.vNo || ''));
        return new Date(b.transactionDate || 0).getTime() - new Date(a.transactionDate || 0).getTime();
      });
      transactions = transactions.slice(skip, skip + l);
    }

    res.json({
      success: true,
      transactions,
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

// Update specific cashbook transaction inline
router.put('/cash-transactions/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const tx = await CashTransaction.findById(req.params.id);
    if (!tx) {
      res.status(404).json({ success: false, message: 'Cashbook transaction not found' });
      return;
    }
    if (!assertOwnBranch(req, res, tx.branchId)) return;

    const oldTxDate = tx.transactionDate;
    const { vNo, transactionDate, type, accountType, category, description, amount } = req.body;
    if (vNo !== undefined) tx.vNo = String(vNo).trim();
    if (transactionDate) tx.transactionDate = parseExcelDate(transactionDate);
    if (type) tx.type = type;
    if (accountType) tx.accountType = accountType;
    if (category) tx.category = String(category).trim().toUpperCase();
    if (description !== undefined) tx.description = description;
    if (amount !== undefined) tx.amount = Number(amount);

    await tx.save();

    const earlierTxDate = oldTxDate && tx.transactionDate
      ? (new Date(oldTxDate) < new Date(tx.transactionDate) ? oldTxDate : tx.transactionDate)
      : (tx.transactionDate || oldTxDate);
    invalidateLedgerCache(tx.branchId, earlierTxDate);

    res.json({
      success: true,
      message: 'Cashbook transaction updated successfully',
      transaction: tx
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete specific cashbook transaction
router.delete('/cash-transactions/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const tx = await CashTransaction.findById(req.params.id);
    if (!tx) {
      res.status(404).json({ success: false, message: 'Cashbook transaction not found' });
      return;
    }
    if (!assertOwnBranch(req, res, tx.branchId)) return;

    const branchId = tx.branchId;
    const txDate = tx.transactionDate;
    await CashTransaction.findByIdAndDelete(tx._id);

    invalidateLedgerCache(branchId, txDate);

    res.json({ success: true, message: 'Cashbook transaction deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/installments/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const inst = await Installment.findById(req.params.id);
    if (!inst) {
      res.status(404).json({ success: false, message: 'Installment not found' });
      return;
    }
    if (!assertOwnBranch(req, res, inst.branchId)) return;

    const oldPaidDate = inst.paidDate;
    const {
      dueDate,
      paidDate,
      expectedAmount,
      allocatedPrincipal,
      allocatedInterest,
      allocatedSavings,
      paidAmount,
      balanceAmount,
      status,
      remarks
    } = req.body;

    if (dueDate) inst.dueDate = parseExcelDate(dueDate);

    // If paidDate (collected date) is explicitly passed
    if (paidDate !== undefined) {
      if (paidDate) {
        inst.paidDate = parseExcelDate(paidDate);
        // If not already paid, setting collected date marks as collected
        if (!paidAmount && (inst.paidAmount === 0 || inst.paidAmount === undefined)) {
          inst.paidAmount = inst.expectedAmount;
          inst.balanceAmount = 0;
          inst.status = 'PAID';
        }
      } else {
        // Clearing collected date resets collection
        inst.paidDate = null;
        if (paidAmount === undefined) {
          inst.paidAmount = 0;
          inst.balanceAmount = inst.expectedAmount;
          inst.status = 'PENDING';
        }
      }
    }

    if (expectedAmount !== undefined) inst.expectedAmount = Number(expectedAmount);
    if (allocatedPrincipal !== undefined) inst.allocatedPrincipal = Number(allocatedPrincipal);
    if (allocatedInterest !== undefined) inst.allocatedInterest = Number(allocatedInterest);
    if (allocatedSavings !== undefined) inst.allocatedSavings = Number(allocatedSavings);
    if (paidAmount !== undefined) {
      inst.paidAmount = Number(paidAmount);
      if (balanceAmount === undefined) {
        inst.balanceAmount = Math.max(0, (inst.expectedAmount || 0) - inst.paidAmount);
      }
      if (inst.paidAmount > 0 && !inst.paidDate) {
        inst.paidDate = inst.dueDate;
      } else if (inst.paidAmount === 0 && paidDate === undefined) {
        inst.paidDate = null;
      }
    }
    if (balanceAmount !== undefined) inst.balanceAmount = Number(balanceAmount);

    if (status) {
      inst.status = status;
      if (status === 'PAID' && !inst.paidDate) {
        inst.paidDate = inst.dueDate;
      } else if (status === 'PENDING') {
        inst.paidDate = null;
        if (paidAmount === undefined) {
          inst.paidAmount = 0;
          inst.balanceAmount = inst.expectedAmount || 0;
        }
      }
    } else if (paidAmount !== undefined) {
      if (inst.paidAmount >= inst.expectedAmount && inst.expectedAmount > 0) {
        inst.status = 'PAID';
      } else if (inst.paidAmount > 0) {
        inst.status = 'PARTIAL';
      } else {
        inst.status = 'PENDING';
      }
    }

    if (remarks !== undefined) inst.remarks = remarks;

    await inst.save();

    // Recalculate loan totalPaid and outstandingTotal
    const allInsts = await Installment.find({ loanId: inst.loanId });
    const totalPaid = allInsts.reduce((sum, item) => sum + (item.paidAmount || 0), 0);
    const loan = await Loan.findById(inst.loanId);
    if (loan) {
      loan.totalPaid = totalPaid;
      loan.outstandingTotal = Math.max(0, (loan.totalPayable || 0) - totalPaid);
      if (loan.outstandingTotal === 0 && (loan.status === 'ACTIVE' || loan.status === 'OVERDUE')) {
        loan.status = 'CLOSED';
        loan.closedDate = inst.paidDate || inst.dueDate || new Date();
      } else if (loan.outstandingTotal > 0 && (loan.status === 'CLOSED' || loan.status === 'SETTLED')) {
        loan.status = 'ACTIVE';
        loan.closedDate = null;
      }
      await loan.save();

      // Check if all loans under this group are settled/closed, update group status
      const groupLoans = await Loan.find({ groupId: loan.groupId });
      const hasLiveLoans = groupLoans.some(l => l.status === 'ACTIVE' || l.status === 'OVERDUE' || l.status === 'BAD_DEBT');
      await Group.findByIdAndUpdate(loan.groupId, {
        status: hasLiveLoans ? 'LIVE' : 'CLOSED'
      });

      // Keep Payment record in sync with installment payment & date
      const rcpt = `RCP-${loan.loanNumber}-W${inst.installmentNumber}`;
      if (inst.paidAmount > 0) {
        const existingPayments = await Payment.find({
          loanId: loan._id,
          $or: [
            { 'allocations.installmentId': inst._id },
            { 'allocations.installmentNumber': inst.installmentNumber },
            { receiptNumber: rcpt }
          ],
          isReversed: { $ne: true }
        }).sort({ paymentDate: -1, createdAt: -1 });

        if (existingPayments.length === 1) {
          const p = existingPayments[0];
          const syncedDate = inst.paidDate || inst.dueDate;
          p.paymentDate = syncedDate;
          p.amount = inst.paidAmount;
          if (p.allocations && p.allocations.length === 1) {
            p.allocations[0].amount = inst.paidAmount;
            p.allocations[0].principalPortion = inst.allocatedPrincipal || 0;
            p.allocations[0].interestPortion = inst.allocatedInterest || 0;
            p.allocations[0].savingsPortion = inst.allocatedSavings || 0;
          }
          await p.save();
          await CashTransaction.updateMany(
            {
              $or: [
                { relatedEntityId: p._id },
                ...(p.receiptNumber ? [{ vNo: p.receiptNumber }] : [])
              ]
            },
            { $set: { amount: inst.paidAmount, transactionDate: syncedDate } }
          );
        } else if (existingPayments.length > 1) {
          // Multi-part collection: update the latest payment date to match inst.paidDate
          const latestP = existingPayments[0];
          latestP.paymentDate = inst.paidDate || inst.dueDate;
          await latestP.save();
        } else {
          const loanBranch = await Branch.findById(loan.branchId);
          const bCode = loanBranch?.code || 'PL';
          let candidateRcpt = rcpt;
          if (await Payment.exists({ receiptNumber: candidateRcpt })) {
            candidateRcpt = await getNextReceiptNumber(bCode);
          }
          let attempts = 0;
          while (attempts < 5) {
            try {
              await Payment.create({
                receiptNumber: candidateRcpt,
                loanId: loan._id,
                customerId: loan.customerId,
                groupId: loan.groupId,
                branchId: loan.branchId,
                paymentDate: inst.paidDate || inst.dueDate,
                amount: inst.paidAmount,
                paymentMethod: 'CASH',
                allocations: [
                  {
                    installmentId: inst._id,
                    installmentNumber: inst.installmentNumber,
                    amount: inst.paidAmount,
                    principalPortion: inst.allocatedPrincipal || 0,
                    interestPortion: inst.allocatedInterest || 0,
                    savingsPortion: inst.allocatedSavings || 0
                  }
                ]
              });
              break;
            } catch (err: any) {
              if (err.code === 11000) {
                candidateRcpt = await getNextReceiptNumber(bCode);
                attempts++;
                continue;
              }
              throw err;
            }
          }
        }
      } else if (inst.paidAmount === 0) {
        const paymentsToDelete = await Payment.find({
          loanId: loan._id,
          isReversed: { $ne: true },
          $or: [
            { 'allocations.installmentId': inst._id },
            { 'allocations.installmentNumber': inst.installmentNumber },
            { receiptNumber: rcpt }
          ]
        }).select('_id receiptNumber').lean();

        const paymentIds = paymentsToDelete.map((p: any) => p._id);
        const receiptNos = paymentsToDelete.map((p: any) => p.receiptNumber).filter(Boolean);
        receiptNos.push(rcpt);

        if (paymentIds.length > 0) {
          await Payment.deleteMany({ _id: { $in: paymentIds } });
        }

        await CashTransaction.deleteMany({
          $or: [
            ...(paymentIds.length > 0 ? [{ relatedEntityId: { $in: paymentIds } }] : []),
            { vNo: { $in: Array.from(new Set(receiptNos)) } }
          ]
        });
      }

      // Sync FollowUp status and balance for this loan
      const overdueInsts = await Installment.find({
        loanId: loan._id,
        $or: [
          { status: 'OVERDUE' },
          { balanceAmount: { $gt: 0 }, dueDate: { $lt: new Date() } }
        ]
      });
      const curOverdue = overdueInsts.reduce((sum, item) => sum + (item.balanceAmount || 0), 0);
      if (curOverdue > 0) {
        await FollowUp.findOneAndUpdate(
          { loanId: loan._id },
          {
            $set: {
              actualPending: curOverdue,
              overdueWeeks: overdueInsts.length,
              status: 'PENDING'
            }
          }
        );
      } else {
        await FollowUp.findOneAndUpdate(
          { loanId: loan._id },
          {
            $set: {
              actualPending: 0,
              status: 'RESOLVED'
            }
          }
        );
      }
    }

    const targetInstDate = inst.paidDate || inst.dueDate;
    const earlierInstDate = oldPaidDate && targetInstDate
      ? (new Date(oldPaidDate) < new Date(targetInstDate) ? oldPaidDate : targetInstDate)
      : (targetInstDate || oldPaidDate);
    invalidateLedgerCache(inst.branchId || loan?.branchId, earlierInstDate);

    res.json({ success: true, installment: inst, message: 'Installment updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Re-align all schedule dates for a loan based on route day
router.post('/loans/:id/realign-schedule-dates', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const loan = await Loan.findById(req.params.id).populate('groupId');
    if (!loan) {
      res.status(404).json({ success: false, message: 'Loan not found' });
      return;
    }
    if ((req.user?.role === 'BRANCH_MANAGER' || req.user?.role === 'COLLECTION_STAFF') && String((loan.branchId as any)?._id || loan.branchId) !== String(req.user?.branchId)) {
      res.status(403).json({ success: false, message: 'Forbidden: You cannot view records outside your assigned branch' });
      return;
    }
    if (!assertOwnBranch(req, res, loan.branchId)) return;

    const installments = await Installment.find({ loanId: loan._id }).sort({ installmentNumber: 1 });
    if (installments.length === 0) {
      res.status(400).json({ success: false, message: 'No installments found for this loan' });
      return;
    }

    // Anchor from the first installment date
    const firstDate = new Date(installments[0].dueDate);
    for (let i = 0; i < installments.length; i++) {
      const newDate = new Date(firstDate.getTime() + i * 7 * 86400 * 1000);
      installments[i].dueDate = newDate;
      await installments[i].save();
    }

    res.json({
      success: true,
      message: `Re-aligned all ${installments.length} installment dates on a strict 7-day weekly schedule starting from ${firstDate.toLocaleDateString('en-GB')}`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ================= GROUPS MASTER =================

router.get('/groups', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { search, collectionDay, branchId } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);
    const baseQuery: any = {};

    if (collectionDay && collectionDay !== 'ALL') baseQuery.collectionDay = collectionDay;

    if (search) {
      const searchRegex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      baseQuery.$or = [
        { name: searchRegex },
        { area: searchRegex }
      ];
      if (!isNaN(parseInt(String(search)))) {
        baseQuery.$or.push({ groupCode: parseInt(String(search)) });
      }
    }

    const perBranch = await mapAcrossBranches(targetBranchId, async (branch) => {
      const query: any = { ...baseQuery };
      if (branch._id) query.branchId = branch._id;
      const groups = await Group.find(query).populate('staffId', 'name username').populate('branchId', 'name code').sort({ groupCode: 1 }).lean();

      const groupIds = groups.map(g => g._id);
      const loanCounts = groupIds.length > 0
        ? await Loan.aggregate([
            { $match: { groupId: { $in: groupIds } } },
            {
              $group: {
                _id: '$groupId',
                totalLoans: { $sum: 1 },
                activeLoans: {
                  $sum: { $cond: [{ $in: ['$status', ['ACTIVE', 'OVERDUE']] }, 1, 0] }
                },
                totalOutstanding: {
                  $sum: { $cond: [{ $in: ['$status', ['ACTIVE', 'OVERDUE']] }, '$outstandingTotal', 0] }
                }
              }
            }
          ])
        : [];

      const countMap = new Map();
      for (const c of loanCounts) {
        countMap.set(String(c._id), c);
      }

      return groups.map((g: any) => {
        const c = countMap.get(String(g._id)) || { totalLoans: 0, activeLoans: 0, totalOutstanding: 0 };
        const staffName = (g.staffId as any)?.name || g.staffName || g.assignedStaffName || '';
        return {
          ...attachBranchRef(g, branch),
          staffName,
          assignedStaffName: staffName,
          totalLoans: c.totalLoans,
          activeLoans: c.activeLoans,
          totalOutstanding: c.totalOutstanding
        };
      });
    });

    const enhanced = perBranch
      .flat()
      .sort((a: any, b: any) => (Number(a.groupCode || 0) - Number(b.groupCode || 0)) || String(a.name || '').localeCompare(String(b.name || '')));

    res.json({ success: true, groups: enhanced });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/groups/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const group = await Group.findById(req.params.id);
    if (!group) {
      res.status(404).json({ success: false, message: 'Group not found' });
      return;
    }
    if (!assertOwnBranch(req, res, group.branchId)) return;

    const { name, groupCode, collectionDay, area, staffName, collectorName, assignedStaffName, headName, headPhone, status, notes } = req.body;
    if (name) group.name = name;
    if (groupCode !== undefined) group.groupCode = Number(groupCode);
    if (collectionDay) group.collectionDay = collectionDay;
    if (area !== undefined) group.area = area;
    if (staffName !== undefined) group.staffName = staffName;
    if (collectorName !== undefined) {
      group.staffName = collectorName;
      (group as any).collectorName = collectorName;
    }
    if (assignedStaffName !== undefined) {
      group.staffName = assignedStaffName;
      (group as any).assignedStaffName = assignedStaffName;
    }
    if (headName !== undefined) group.headName = headName;
    if (headPhone !== undefined) group.headPhone = headPhone;
    if (status) (group as any).status = status;
    if (notes !== undefined) (group as any).notes = notes;

    await group.save();

    // If collectionDay was updated, update all loans under this group too
    if (collectionDay) {
      await Loan.updateMany({ groupId: group._id }, { $set: { collectionDay } });
    }
    invalidateDashboardCache(group.branchId);

    res.json({ success: true, group, message: 'Group updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
