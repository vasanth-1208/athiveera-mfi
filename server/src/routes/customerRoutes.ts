import { Router, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Customer } from '../models/Customer';
import { Branch } from '../models/Branch';
import { Loan } from '../models/Loan';
import { Installment } from '../models/Installment';
import { Payment } from '../models/Payment';
import { FollowUp } from '../models/FollowUp';
import { getNextCustomerId } from '../services/customerService';
import { authenticate } from '../middleware/auth';
import { assertOwnBranch, enforceBranchScope, requireRole } from '../middleware/roles';
import { tenantContext, withTenant, isMadathukulamBranch } from '../config/tenantContext';
import { attachBranchRef, mapAcrossBranches, resolveScopedBranchId } from '../utils/branchScope';
import { invalidateDashboardCache } from './dashboardRoutes';
import { mergeLedgerReceipts } from '../utils/ledgerReceipts';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);

const isLoanActiveStatus = (status?: string) => status === 'ACTIVE' || status === 'OVERDUE';

async function fetchBucketedCustomers(
  bucketQueries: any[],
  sortObj: any,
  skip: number,
  limit: number
): Promise<any[]> {
  if (skip === 0) {
    const results: any[] = [];
    let remaining = limit;
    for (let i = 0; i < bucketQueries.length && remaining > 0; i++) {
      const docs = await Customer.find(bucketQueries[i])
        .populate('branchId', 'name code')
        .populate('activeGroupId', 'name collectionDay groupCode')
        .sort(sortObj)
        .limit(remaining)
        .lean();
      results.push(...docs);
      remaining -= docs.length;
    }
    return results;
  }

  const counts = await Promise.all(bucketQueries.map((q) => Customer.countDocuments(q)));
  const results: any[] = [];
  let offset = skip;
  let remaining = limit;

  for (let i = 0; i < bucketQueries.length && remaining > 0; i++) {
    const bucketCount = counts[i];
    if (offset >= bucketCount) {
      offset -= bucketCount;
      continue;
    }
    const docs = await Customer.find(bucketQueries[i])
      .populate('branchId', 'name code')
      .populate('activeGroupId', 'name collectionDay groupCode')
      .sort(sortObj)
      .skip(offset)
      .limit(remaining)
      .lean();
    results.push(...docs);
    remaining -= docs.length;
    offset = 0;
  }

  return results;
}

router.get('/', async (req: Request, res: Response) => {
  try {
    const { search, area, branchId, page = 1, limit = 100, sortBy = 'id_asc' } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);
    const baseQuery: any = {};

    const hasAreaFilter = Boolean(area && area !== 'ALL' && String(area).trim() !== '');
    if (hasAreaFilter) {
      baseQuery.area = area;
    }

    const hasSearchFilter = Boolean(search && String(search).trim() !== '');
    if (hasSearchFilter) {
      const escapedSearch = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escapedSearch, 'i');
      baseQuery.$or = [
        { name: searchRegex },
        { phone: searchRegex },
        { customerId: searchRegex },
        { area: searchRegex }
      ];
    }

    const hasAnyFilter = hasAreaFilter || hasSearchFilter;

    const p = Math.max(1, parseInt(String(page)) || 1);
    let l = limit === 'all' || limit === 'ALL' || limit === '0' ? 5000 : (parseInt(String(limit)) || 100);
    if (l <= 0) l = 100;

    const sortStr = String(sortBy || 'id_asc');
    let sortObj: any = { customerId: 1 };
    if (sortStr === 'id_desc') sortObj = { customerId: -1 };
    else if (sortStr === 'name_asc') sortObj = { name: 1 };
    else if (sortStr === 'name_desc') sortObj = { name: -1 };
    else if (sortStr === 'newest') sortObj = { createdAt: -1 };
    else if (sortStr === 'oldest') sortObj = { createdAt: 1 };

    const skip = (p - 1) * l;
    const useDefaultActiveFirst = !hasAnyFilter && sortStr === 'id_asc';
    const useExplicitStatusSort = sortStr === 'status_asc' || sortStr === 'status_desc';
    const isConsolidated = !targetBranchId;

    const perBranchResults = await mapAcrossBranches(targetBranchId, async (branch) => {
      const query: any = { ...baseQuery };
      const loanScopeQuery: any = {};
      if (branch._id) {
        query.branchId = branch._id;
        loanScopeQuery.branchId = branch._id;
      }

      const needStatusBuckets = useDefaultActiveFirst || useExplicitStatusSort;
      const [
        total,
        activeCount,
        closedCount,
        activeLoansCount,
        closedLoansCount,
        activeCustIds,
        rawClosedCustIds
      ] = await Promise.all([
        Customer.countDocuments(query),
        Customer.countDocuments({ ...query, status: 'ACTIVE' }),
        Customer.countDocuments({ ...query, status: { $in: ['CLOSED', 'SETTLED', 'INACTIVE'] } }),
        Loan.countDocuments({ ...loanScopeQuery, status: { $in: ['ACTIVE', 'OVERDUE'] } }),
        Loan.countDocuments({ ...loanScopeQuery, status: 'CLOSED' }),
        needStatusBuckets
          ? Loan.distinct('customerId', { ...loanScopeQuery, status: { $in: ['ACTIVE', 'OVERDUE'] } })
          : Promise.resolve([]),
        sortStr === 'status_desc'
          ? Loan.distinct('customerId', { ...loanScopeQuery, status: { $in: ['CLOSED', 'SETTLED'] } })
          : Promise.resolve([])
      ]);

      const branchSkip = isConsolidated ? 0 : skip;
      const branchLimit = isConsolidated ? skip + l : l;

      let customers: any[];
      const activeIdSet = new Set(activeCustIds.map((id: any) => String(id)));
      let closedIdSet = new Set<string>();

      if (needStatusBuckets) {
        if (sortStr === 'status_desc') {
          const closedCustIds = rawClosedCustIds.filter((id: any) => !activeIdSet.has(String(id)));
          closedIdSet = new Set(closedCustIds.map((id: any) => String(id)));
          customers = await fetchBucketedCustomers(
            [
              { ...query, _id: { $in: closedCustIds } },
              { ...query, _id: { $in: activeCustIds } },
              { ...query, _id: { $nin: [...activeCustIds, ...closedCustIds] } }
            ],
            { customerId: 1 },
            branchSkip,
            branchLimit
          );
        } else {
          customers = await fetchBucketedCustomers(
            [
              { ...query, _id: { $in: activeCustIds } },
              { ...query, _id: { $nin: activeCustIds } }
            ],
            { customerId: 1 },
            branchSkip,
            branchLimit
          );
        }
      } else {
        customers = await Customer.find(query)
          .populate('branchId', 'name code')
          .populate('activeGroupId', 'name collectionDay groupCode')
          .sort(sortObj)
          .skip(branchSkip)
          .limit(branchLimit)
          .lean();
      }

      const customerIds = customers.map(c => c._id);
      const loans = customerIds.length > 0
        ? await Loan.find({ customerId: { $in: customerIds } })
            .select('customerId loanNumber loanAccountNumber status principal totalPayable totalReceivable amountPaid totalPaid outstandingTotal productType productTier')
            .lean()
        : [];

      const loanMap = new Map();
      for (const loan of loans) {
        const existing = loanMap.get(String(loan.customerId));
        if (!existing || (isLoanActiveStatus(loan.status) && !isLoanActiveStatus(existing.status))) {
          loanMap.set(String(loan.customerId), loan);
        }
      }

      const enhanced = customers.map(c => {
        const doc: any = attachBranchRef(c, branch);
        doc.loan = loanMap.get(String(c._id)) || null;
        if (sortStr === 'status_desc') {
          doc._bucketRank = closedIdSet.has(String(c._id)) ? 0 : (activeIdSet.has(String(c._id)) ? 1 : 2);
        } else if (useDefaultActiveFirst || sortStr === 'status_asc') {
          doc._bucketRank = activeIdSet.has(String(c._id)) ? 0 : 1;
        }
        return doc;
      });

      return {
        total,
        activeCount,
        closedCount,
        activeLoansCount,
        closedLoansCount,
        customers: enhanced
      };
    });

    const total = perBranchResults.reduce((s, r) => s + r.total, 0);
    const activeCount = perBranchResults.reduce((s, r) => s + r.activeCount, 0);
    const closedCount = perBranchResults.reduce((s, r) => s + r.closedCount, 0);
    const activeLoansCount = perBranchResults.reduce((s, r) => s + r.activeLoansCount, 0);
    const closedLoansCount = perBranchResults.reduce((s, r) => s + r.closedLoansCount, 0);

    let mergedCustomers = perBranchResults.flatMap(r => r.customers);
    if (perBranchResults.length > 1) {
      mergedCustomers.sort((a: any, b: any) => {
        if (useDefaultActiveFirst || useExplicitStatusSort) {
          const rankDiff = (a._bucketRank ?? 9) - (b._bucketRank ?? 9);
          if (rankDiff !== 0) return rankDiff;
          return String(a.customerId || '').localeCompare(String(b.customerId || ''));
        }
        if (sortStr === 'id_desc') return String(b.customerId || '').localeCompare(String(a.customerId || ''));
        if (sortStr === 'name_asc') return String(a.name || '').localeCompare(String(b.name || ''));
        if (sortStr === 'name_desc') return String(b.name || '').localeCompare(String(a.name || ''));
        if (sortStr === 'newest') return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
        if (sortStr === 'oldest') return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
        return String(a.customerId || '').localeCompare(String(b.customerId || ''));
      });
      mergedCustomers = mergedCustomers.slice(skip, skip + l);
    }

    const enhancedCustomers = mergedCustomers.map(({ _bucketRank, ...rest }) => rest);

    res.json({
      success: true,
      customers: enhancedCustomers,
      counts: {
        total,
        active: activeCount,
        closed: closedCount,
        activeLoansCount,
        closedLoansCount
      },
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

// GET /api/customers/check-duplicate - Real-time duplicate entry detector for KYC and contact numbers
router.get('/check-duplicate', async (req: Request, res: Response) => {
  try {
    const {
      aadharNumber,
      voterIdNumber,
      smartCardNumber,
      panNumber,
      phone,
      excludeId
    } = req.query;

    const conditions: any[] = [];
    const fieldMap: Record<string, string> = {};

    if (aadharNumber && String(aadharNumber).trim().length >= 4) {
      const cleanAadhar = String(aadharNumber).trim();
      conditions.push({ aadharNumber: cleanAadhar });
      fieldMap['aadharNumber'] = cleanAadhar;
    }

    if (voterIdNumber && String(voterIdNumber).trim().length >= 3) {
      const cleanVoter = String(voterIdNumber).trim().toUpperCase();
      conditions.push({ voterIdNumber: cleanVoter });
      fieldMap['voterIdNumber'] = cleanVoter;
    }

    if (smartCardNumber && String(smartCardNumber).trim().length >= 3) {
      const cleanSmart = String(smartCardNumber).trim().toUpperCase();
      conditions.push({ smartCardNumber: cleanSmart });
      fieldMap['smartCardNumber'] = cleanSmart;
    }

    if (panNumber && String(panNumber).trim().length >= 5) {
      const cleanPan = String(panNumber).trim().toUpperCase();
      conditions.push({ panNumber: cleanPan });
      fieldMap['panNumber'] = cleanPan;
    }

    if (phone && String(phone).trim().length >= 8) {
      const cleanPhone = String(phone).trim();
      conditions.push({ phone: cleanPhone });
      fieldMap['phone'] = cleanPhone;
    }

    if (conditions.length === 0) {
      res.json({ success: true, exists: false });
      return;
    }

    const query: any = { $or: conditions };
    if (excludeId && mongoose.Types.ObjectId.isValid(String(excludeId))) {
      query._id = { $ne: excludeId };
    }

    const existingCustomer = await Customer.findOne(query).populate('branchId', 'name code').lean();

    if (!existingCustomer) {
      res.json({ success: true, exists: false });
      return;
    }

    // Determine which field matched
    let matchedField = 'KYC Number';
    let matchedValue = '';

    if (fieldMap['aadharNumber'] && existingCustomer.aadharNumber === fieldMap['aadharNumber']) {
      matchedField = 'Aadhaar Card';
      matchedValue = existingCustomer.aadharNumber;
    } else if (fieldMap['voterIdNumber'] && existingCustomer.voterIdNumber?.toUpperCase() === fieldMap['voterIdNumber']) {
      matchedField = 'Voter ID';
      matchedValue = existingCustomer.voterIdNumber;
    } else if (fieldMap['smartCardNumber'] && existingCustomer.smartCardNumber?.toUpperCase() === fieldMap['smartCardNumber']) {
      matchedField = 'Smart Card (Ration Card)';
      matchedValue = existingCustomer.smartCardNumber;
    } else if (fieldMap['panNumber'] && existingCustomer.panNumber?.toUpperCase() === fieldMap['panNumber']) {
      matchedField = 'PAN Card';
      matchedValue = existingCustomer.panNumber;
    } else if (fieldMap['phone'] && existingCustomer.phone === fieldMap['phone']) {
      matchedField = 'Phone Number';
      matchedValue = existingCustomer.phone;
    }

    res.json({
      success: true,
      exists: true,
      matchedField,
      matchedValue,
      customer: {
        _id: existingCustomer._id,
        customerId: existingCustomer.customerId,
        name: existingCustomer.name,
        phone: existingCustomer.phone,
        area: existingCustomer.area,
        branchName: (existingCustomer.branchId as any)?.name || '',
        aadharNumber: existingCustomer.aadharNumber,
        voterIdNumber: existingCustomer.voterIdNumber,
        smartCardNumber: existingCustomer.smartCardNumber,
        panNumber: existingCustomer.panNumber,
        spouseName: existingCustomer.spouseName,
        nomineeName: existingCustomer.nomineeName,
        nomineePhone: existingCustomer.nomineePhone,
        nomineeRelationship: existingCustomer.nomineeRelationship
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/:id', async (req: Request, res: Response) => {
  try {
    let customer = await Customer.findById(req.params.id)
      .populate('branchId')
      .populate('activeGroupId');

    if (!customer) {
      const currentStore = tenantContext.getStore();
      const altTenant = currentStore?.isMadathukulam ? 'PL' : 'MD';
      customer = await withTenant(altTenant, async () => {
        return Customer.findById(req.params.id)
          .populate('branchId')
          .populate('activeGroupId');
      });
    }

    if (!customer) {
      res.status(404).json({ success: false, message: 'Customer not found' });
      return;
    }

    // Branch authorization check
    if (
      req.user?.role !== 'MAIN_ADMIN' &&
      req.user?.role !== 'BRANCH_ADMIN' &&
      String((customer.branchId as any)?._id || customer.branchId) !== String(req.user?.branchId)
    ) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }

    const custBranchCode = isMadathukulamBranch(String((customer.branchId as any)?._id || customer.branchId)) ? 'MD' : 'PL';

    // Fetch related loan history in customer's branch
    const { loans, activeLoan, installments, payments, followUps } = await withTenant(custBranchCode, async () => {
      const lList = await Loan.find({ customerId: customer!._id })
        .populate('groupId', 'name collectionDay monthlyScheduleType monthlyDayOfMonth monthlyWeekOrdinal monthlyWeekday')
        .sort({ createdAt: -1 });

      const aLoan = lList.find(l => l.status === 'ACTIVE' || l.status === 'OVERDUE') || lList[0];
      let insts: any[] = [];
      let pymts: any[] = [];

      if (aLoan) {
        insts = await Installment.find({ loanId: aLoan._id }).sort({ installmentNumber: 1 });
        const rawPymts = await Payment.find({ loanId: aLoan._id, isReversed: false })
          .populate('collectorId', 'name')
          .sort({ paymentDate: -1 });
        pymts = mergeLedgerReceipts(aLoan, insts, rawPymts);
      }

      const fUps = await FollowUp.find({ customerId: customer!._id }).sort({ createdAt: -1 });
      return { loans: lList, activeLoan: aLoan, installments: insts, payments: pymts, followUps: fUps };
    });

    res.json({
      success: true,
      customer,
      loans,
      activeLoan,
      installments,
      payments,
      followUps
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const {
      name,
      phone,
      nomineePhone,
      address,
      area,
      activeGroupId,
      notes,
      smartCardNumber,
      aadharNumber,
      voterIdNumber,
      panNumber,
      spouseName,
      nomineeName,
      nomineeRelationship
    } = req.body;

    if (!name) {
      res.status(400).json({ success: false, message: 'Customer name is required' });
      return;
    }

    // Duplicate check on KYC & Phone
    const dupChecks: any[] = [];
    if (aadharNumber && String(aadharNumber).trim().length >= 4) {
      dupChecks.push({ aadharNumber: String(aadharNumber).trim() });
    }
    if (voterIdNumber && String(voterIdNumber).trim().length >= 3) {
      dupChecks.push({ voterIdNumber: String(voterIdNumber).trim().toUpperCase() });
    }
    if (smartCardNumber && String(smartCardNumber).trim().length >= 3) {
      dupChecks.push({ smartCardNumber: String(smartCardNumber).trim().toUpperCase() });
    }
    if (panNumber && String(panNumber).trim().length >= 5) {
      dupChecks.push({ panNumber: String(panNumber).trim().toUpperCase() });
    }
    if (phone && String(phone).trim().length >= 8) {
      dupChecks.push({ phone: String(phone).trim() });
    }

    if (dupChecks.length > 0) {
      const existing = await Customer.findOne({ $or: dupChecks }).populate('branchId', 'name').lean();
      if (existing) {
        let fieldName = 'KYC details';
        if (aadharNumber && existing.aadharNumber === String(aadharNumber).trim()) fieldName = 'Aadhaar Number';
        else if (voterIdNumber && existing.voterIdNumber?.toUpperCase() === String(voterIdNumber).trim().toUpperCase()) fieldName = 'Voter ID';
        else if (smartCardNumber && existing.smartCardNumber?.toUpperCase() === String(smartCardNumber).trim().toUpperCase()) fieldName = 'Smart Card';
        else if (panNumber && existing.panNumber?.toUpperCase() === String(panNumber).trim().toUpperCase()) fieldName = 'PAN Number';
        else if (phone && existing.phone === String(phone).trim()) fieldName = 'Phone Number';

        res.status(400).json({
          success: false,
          message: `Customer already exists with this ${fieldName}: ${existing.name} (${existing.customerId}) in ${(existing.branchId as any)?.name || existing.area || 'system'}`
        });
        return;
      }
    }

    const branchId = req.user?.role === 'MAIN_ADMIN' ? (req.body.branchId || req.user?.branchId) : req.user?.branchId;
    if (!branchId) {
      res.status(400).json({ success: false, message: 'Branch ID is required' });
      return;
    }

    const branch = await Branch.findById(branchId);
    const customerId = await getNextCustomerId(branch?.code || 'PL');

    const customer = await Customer.create({
      customerId,
      name: name.trim(),
      phone: phone ? String(phone).trim() : '',
      nomineePhone: nomineePhone ? String(nomineePhone).trim() : '',
      address: address ? String(address).trim() : '',
      area: area ? String(area).trim() : '',
      branchId,
      activeGroupId: activeGroupId || null,
      notes: notes || '',
      smartCardNumber: smartCardNumber ? String(smartCardNumber).trim().toUpperCase() : '',
      aadharNumber: aadharNumber ? String(aadharNumber).trim() : '',
      voterIdNumber: voterIdNumber ? String(voterIdNumber).trim().toUpperCase() : '',
      panNumber: panNumber ? String(panNumber).trim().toUpperCase() : '',
      spouseName: spouseName ? String(spouseName).trim() : '',
      nomineeName: nomineeName ? String(nomineeName).trim() : '',
      nomineeRelationship: nomineeRelationship ? String(nomineeRelationship).trim() : '',
      status: 'ACTIVE'
    });

    invalidateDashboardCache(customer.branchId);
    res.status(201).json({ success: true, customer });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      res.status(404).json({ success: false, message: 'Customer not found' });
      return;
    }

    if (!assertOwnBranch(req, res, customer.branchId)) return;

    const {
      name,
      phone,
      spouseName,
      nomineeName,
      nomineeRelationship,
      nomineePhone,
      address,
      area,
      smartCardNumber,
      aadharNumber,
      voterIdNumber,
      panNumber,
      activeGroupId,
      status,
      notes
    } = req.body;

    // Duplicate check on KYC & Phone excluding current customer
    const dupChecks: any[] = [];
    if (aadharNumber && String(aadharNumber).trim().length >= 4) {
      dupChecks.push({ aadharNumber: String(aadharNumber).trim() });
    }
    if (voterIdNumber && String(voterIdNumber).trim().length >= 3) {
      dupChecks.push({ voterIdNumber: String(voterIdNumber).trim().toUpperCase() });
    }
    if (smartCardNumber && String(smartCardNumber).trim().length >= 3) {
      dupChecks.push({ smartCardNumber: String(smartCardNumber).trim().toUpperCase() });
    }
    if (panNumber && String(panNumber).trim().length >= 5) {
      dupChecks.push({ panNumber: String(panNumber).trim().toUpperCase() });
    }
    if (phone && String(phone).trim().length >= 8) {
      dupChecks.push({ phone: String(phone).trim() });
    }

    if (dupChecks.length > 0) {
      const existing = await Customer.findOne({ _id: { $ne: req.params.id }, $or: dupChecks }).populate('branchId', 'name').lean();
      if (existing) {
        let fieldName = 'KYC details';
        if (aadharNumber && existing.aadharNumber === String(aadharNumber).trim()) fieldName = 'Aadhaar Number';
        else if (voterIdNumber && existing.voterIdNumber?.toUpperCase() === String(voterIdNumber).trim().toUpperCase()) fieldName = 'Voter ID';
        else if (smartCardNumber && existing.smartCardNumber?.toUpperCase() === String(smartCardNumber).trim().toUpperCase()) fieldName = 'Smart Card';
        else if (panNumber && existing.panNumber?.toUpperCase() === String(panNumber).trim().toUpperCase()) fieldName = 'PAN Number';
        else if (phone && existing.phone === String(phone).trim()) fieldName = 'Phone Number';

        res.status(400).json({
          success: false,
          message: `Cannot update: ${fieldName} already belongs to another customer: ${existing.name} (${existing.customerId}) in ${(existing.branchId as any)?.name || existing.area || 'system'}`
        });
        return;
      }
    }

    if (name) customer.name = String(name).trim();
    if (phone !== undefined) customer.phone = String(phone).trim();
    if (spouseName !== undefined) customer.spouseName = String(spouseName).trim();
    if (nomineeName !== undefined) customer.nomineeName = String(nomineeName).trim();
    if (nomineeRelationship !== undefined) customer.nomineeRelationship = String(nomineeRelationship).trim();
    if (nomineePhone !== undefined) customer.nomineePhone = String(nomineePhone).trim();
    if (address !== undefined) customer.address = String(address).trim();
    if (area !== undefined) customer.area = String(area).trim();
    if (smartCardNumber !== undefined) customer.smartCardNumber = String(smartCardNumber).trim().toUpperCase();
    if (aadharNumber !== undefined) customer.aadharNumber = String(aadharNumber).trim();
    if (voterIdNumber !== undefined) customer.voterIdNumber = String(voterIdNumber).trim().toUpperCase();
    if (panNumber !== undefined) customer.panNumber = String(panNumber).trim().toUpperCase();
    if (activeGroupId !== undefined) customer.activeGroupId = activeGroupId;
    if (status) customer.status = status;
    if (notes !== undefined) customer.notes = notes;

    await customer.save();

    // Sync denormalized borrower fields onto existing Loan documents
    const loanSync: any = {};
    if (name) loanSync.customerName = customer.name;
    if (phone !== undefined) loanSync.customerPhone = customer.phone;
    if (spouseName !== undefined) loanSync.spouseName = customer.spouseName;
    if (nomineeName !== undefined) loanSync.nomineeName = customer.nomineeName;
    if (nomineePhone !== undefined) loanSync.nomineePhone = customer.nomineePhone;
    if (Object.keys(loanSync).length > 0) {
      await Loan.updateMany({ customerId: customer._id }, { $set: loanSync });
    }

    invalidateDashboardCache(customer.branchId);
    res.json({ success: true, customer, message: 'Customer profile updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete customer (MAIN_ADMIN only)
router.delete('/:id', requireRole('MAIN_ADMIN'), async (req: Request, res: Response) => {
  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      res.status(404).json({ success: false, message: 'Customer not found' });
      return;
    }
    if (!assertOwnBranch(req, res, customer.branchId)) return;

    const hasLoans = await Loan.exists({ customerId: customer._id });
    if (hasLoans) {
      res.status(400).json({
        success: false,
        message: `Cannot delete ${customer.name} (${customer.customerId}) because they have existing loan records.`
      });
      return;
    }

    await Customer.findByIdAndDelete(req.params.id);
    invalidateDashboardCache(customer.branchId);
    res.json({ success: true, message: `Customer ${customer.name} deleted successfully` });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
