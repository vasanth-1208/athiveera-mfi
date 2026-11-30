import { Router, Request, Response } from 'express';
import { Expense } from '../models/Expense';
import { Branch } from '../models/Branch';
import { Settings } from '../models/Settings';
import { User } from '../models/User';
import { recordCashbookEntry } from '../services/cashbookService';
import { getNextVoucherNumber } from '../services/expenseService';
import { invalidateLedgerCache } from './cashbookRoutes';
import { authenticate } from '../middleware/auth';
import { assertOwnBranch, enforceBranchScope, requirePageAccess, requireRole } from '../middleware/roles';
import { withTenant } from '../config/tenantContext';
import { attachBranchRef, mapAcrossBranches, resolveScopedBranchId } from '../utils/branchScope';

const router = Router();

const sortCategories = (cats: any[]): string[] =>
  Array.from(
    new Set(
      (cats || [])
        .map((c: any) => String(c || '').trim().toUpperCase())
        .filter(Boolean)
    )
  ).sort((a, b) => a.localeCompare(b));

async function getOrInitExpenseCategories(): Promise<string[]> {
  let settings = await Settings.findOne({ branchId: null });
  if (!settings || !settings.expenseCategoriesInitialized) {
    const [plCats, mdCats] = await Promise.all([
      withTenant('PL', () => Expense.distinct('category')).catch(() => []),
      withTenant('MD', () => Expense.distinct('category')).catch(() => [])
    ]);
    const sorted = sortCategories([...plCats, ...mdCats]);
    settings = await Settings.findOneAndUpdate(
      { branchId: null },
      { $set: { expenseCategories: sorted, expenseCategoriesInitialized: true } },
      { upsert: true, new: true }
    );
  }
  return sortCategories(Array.isArray(settings?.expenseCategories) ? settings!.expenseCategories : []);
}

router.use(authenticate);
router.use(enforceBranchScope);
router.use(requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'));
router.use(requirePageAccess('expenses'));

router.get('/categories', async (_req: Request, res: Response) => {
  try {
    const categories = await getOrInitExpenseCategories();
    res.json({ success: true, categories });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/categories', async (req: Request, res: Response) => {
  try {
    const cleanName = String(req.body?.name || '').trim().toUpperCase();
    if (!cleanName) {
      res.status(400).json({ success: false, message: 'Category name is required' });
      return;
    }
    const existing = await getOrInitExpenseCategories();
    const categories = sortCategories([...existing, cleanName]);
    if (!existing.includes(cleanName) || existing.join('|') !== categories.join('|')) {
      await Settings.findOneAndUpdate(
        { branchId: null },
        { $set: { expenseCategories: categories, expenseCategoriesInitialized: true } },
        { upsert: true, new: true }
      );
    }
    res.status(201).json({ success: true, category: cleanName, categories });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.delete('/categories', async (req: Request, res: Response) => {
  try {
    const cleanName = String(req.body?.name || req.query?.name || '').trim().toUpperCase();
    if (!cleanName) {
      res.status(400).json({ success: false, message: 'Category name is required' });
      return;
    }
    const existing = await getOrInitExpenseCategories();
    if (!existing.includes(cleanName)) {
      res.status(404).json({ success: false, message: 'Category not found' });
      return;
    }
    if (existing.length <= 1) {
      res.status(400).json({ success: false, message: 'At least one expense category must remain' });
      return;
    }
    const remaining = sortCategories(existing.filter(c => c !== cleanName));
    const updated = await Settings.findOneAndUpdate(
      { branchId: null },
      { $set: { expenseCategories: remaining, expenseCategoriesInitialized: true } },
      { new: true }
    );
    res.json({
      success: true,
      removed: cleanName,
      categories: sortCategories(updated?.expenseCategories || remaining),
      message: `Category "${cleanName}" removed`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/', async (req: Request, res: Response) => {
  try {
    const { branchId, category, startDate, endDate, status } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);
    const baseQuery: any = {};

    if (category) baseQuery.category = category;
    if (status) baseQuery.status = status;

    if (startDate || endDate) {
      baseQuery.expenseDate = {};
      if (startDate) baseQuery.expenseDate.$gte = new Date(String(startDate).includes('T') ? String(startDate) : `${String(startDate).trim()}T00:00:00.000Z`);
      if (endDate) baseQuery.expenseDate.$lte = new Date(String(endDate).includes('T') ? String(endDate) : `${String(endDate).trim()}T23:59:59.999Z`);
    }

    const perBranch = await mapAcrossBranches(targetBranchId, async (branch) => {
      const query: any = { ...baseQuery };
      if (branch._id) query.branchId = branch._id;
      const list = await Expense.find(query)
        .populate('branchId', 'name code')
        .populate('staffId', 'name username')
        .populate('approvedById', 'name')
        .sort({ expenseDate: -1 })
        .lean();
      return list.map((e: any) => attachBranchRef(e, branch));
    });

    const expenses = perBranch
      .flat()
      .sort((a: any, b: any) => new Date(b.expenseDate || 0).getTime() - new Date(a.expenseDate || 0).getTime());

    const totalAmount = expenses.reduce((sum: number, e: any) => sum + (e.amount || 0), 0);

    res.json({ success: true, expenses, totalAmount });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Create operating expense or travel KM claim
router.post('/', async (req: Request, res: Response) => {
  try {
    const {
      category,
      amount,
      description,
      billRef,
      isTravelKM,
      travelKM,
      fuelRate: customFuelRate,
      staffId,
      staffName: customStaffName,
      paymentMethod = 'CASH',
      expenseDate
    } = req.body;
    const branchId = req.user?.role === 'MAIN_ADMIN' ? (req.body.branchId || req.user?.branchId) : req.user?.branchId;

    if (!branchId || !category) {
      res.status(400).json({ success: false, message: 'Branch and category are required' });
      return;
    }

    let finalAmount = parseFloat(amount);
    let fuelRate = parseFloat(customFuelRate) || 0;
    let travelDistance = parseFloat(travelKM) || 0;

    if (isNaN(finalAmount) || finalAmount === 0) {
      res.status(400).json({ success: false, message: 'Expense amount cannot be zero' });
      return;
    }

    // Determine staff assignment
    let assignedStaffId = req.user?.id || null;
    let assignedStaffName = req.user?.name || '';

    if (staffId && staffId !== 'undefined' && staffId !== 'null' && staffId !== '') {
      assignedStaffId = staffId;
      if (customStaffName) {
        assignedStaffName = customStaffName;
      } else {
        const u = await User.findById(staffId);
        if (u) assignedStaffName = u.name;
      }
    } else if (customStaffName) {
      assignedStaffName = customStaffName;
    }

    // Auto-generate branch-scoped sequential voucher number e.g. ATH-PL-VCH-0209 or ATH-MD-VCH-0001
    const branch = await Branch.findById(branchId).lean();
    const bCode = (branch?.code || 'PL').trim().toUpperCase();
    const voucherNumber = await getNextVoucherNumber(bCode);

    const expense = await Expense.create({
      voucherNumber,
      branchId,
      expenseDate: expenseDate ? new Date(expenseDate) : new Date(),
      category: category.trim(),
      amount: finalAmount,
      billRef: billRef || '',
      description: description || '',
      travelKM: travelDistance,
      fuelRate,
      staffId: assignedStaffId,
      staffName: assignedStaffName,
      paymentMethod,
      status: req.user?.role === 'MAIN_ADMIN' || req.user?.role === 'BRANCH_ADMIN' || req.user?.role === 'BRANCH_MANAGER' ? 'APPROVED' : 'PENDING',
      approvedById: req.user?.role !== 'COLLECTION_STAFF' ? req.user?.id : null
    });

    // If auto-approved, record cashbook entry (Credit for negative/inflow, Debit for positive/outflow)
    if (expense.status === 'APPROVED') {
      const isCreditInflow = expense.amount < 0;
      const txType = isCreditInflow ? 'CREDIT' : 'DEBIT';
      const txAmount = Math.abs(expense.amount);

      await recordCashbookEntry({
        branchId,
        transactionDate: expense.expenseDate,
        type: txType,
        accountType: paymentMethod,
        category: expense.category,
        amount: txAmount,
        vNo: billRef || '',
        relatedEntityType: 'EXPENSE',
        relatedEntityId: expense._id,
        description: expense.description || (isCreditInflow ? `Credit recovery for ${expense.category}` : `Expense for ${expense.category}`),
        createdById: req.user?.id
      });
      invalidateLedgerCache(branchId, expense.expenseDate);
    }

    res.status(201).json({ success: true, expense });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Approve pending staff expense claim
router.put('/:id/approve', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      res.status(404).json({ success: false, message: 'Expense not found' });
      return;
    }

    if (!assertOwnBranch(req, res, expense.branchId)) return;

    if (expense.status === 'APPROVED') {
      res.status(400).json({ success: false, message: 'Expense already approved' });
      return;
    }

    expense.status = 'APPROVED';
    expense.approvedById = req.user?.id as any;
    await expense.save();

    const isCreditInflow = expense.amount < 0;
    const txType = isCreditInflow ? 'CREDIT' : 'DEBIT';
    const txAmount = Math.abs(expense.amount);

    // Record cashbook entry
    await recordCashbookEntry({
      branchId: expense.branchId,
      transactionDate: expense.expenseDate,
      type: txType,
      accountType: expense.paymentMethod,
      category: expense.category,
      amount: txAmount,
      vNo: expense.voucherNumber || expense.billRef || '',
      relatedEntityType: 'EXPENSE',
      relatedEntityId: expense._id,
      description: `Approved ${isCreditInflow ? 'recovery credit' : 'expense'}: ${expense.description}`,
      createdById: req.user?.id
    });
    invalidateLedgerCache(expense.branchId);

    res.json({ success: true, expense, message: 'Expense approved and cashbook updated' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Update expense (Manager & Admin - all fields)
router.put('/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      res.status(404).json({ success: false, message: 'Expense not found' });
      return;
    }

    if (!assertOwnBranch(req, res, expense.branchId)) return;

    const wasApproved = expense.status === 'APPROVED';
    const oldAmount = expense.amount;
    const oldMethod = expense.paymentMethod;
    const oldBillRef = expense.billRef || '';

    const { category, amount, billRef, description, travelKM, fuelRate, staffId, staffName, paymentMethod, status } = req.body;
    if (amount !== undefined) {
      const numAmt = Number(amount);
      if (!Number.isFinite(numAmt) || numAmt === 0) {
        res.status(400).json({ success: false, message: 'Expense amount must be a valid non-zero number' });
        return;
      }
      expense.amount = numAmt;
    }
    if (category) expense.category = category;
    if (billRef !== undefined) expense.billRef = billRef;
    if (description !== undefined) expense.description = description;
    if (travelKM !== undefined) expense.travelKM = Number(travelKM);
    if (fuelRate !== undefined) expense.fuelRate = Number(fuelRate);
    if (staffId !== undefined) {
      expense.staffId = staffId || null;
      if (staffName) {
        expense.staffName = staffName;
      } else if (staffId) {
        const u = await User.findById(staffId);
        if (u) expense.staffName = u.name;
      }
    } else if (staffName !== undefined) {
      expense.staffName = staffName;
    }
    if (paymentMethod) expense.paymentMethod = paymentMethod;
    if (status) {
      expense.status = status;
      if (status === 'APPROVED' && !expense.approvedById) {
        expense.approvedById = req.user?.id as any;
      }
    }

    await expense.save();

    if (wasApproved) {
      const { CashTransaction } = await import('../models/CashTransaction');
      await CashTransaction.deleteMany({
        $or: [
          { relatedEntityId: expense._id },
          { relatedEntityType: 'EXPENSE', vNo: oldBillRef || '__NO_REF__', amount: Math.abs(oldAmount), branchId: expense.branchId }
        ]
      });
      const branch = await Branch.findById(expense.branchId);
      if (branch) {
        const wasCreditInflow = oldAmount < 0;
        const delta = wasCreditInflow ? -Math.abs(oldAmount) : Math.abs(oldAmount);
        if (oldMethod === 'CASH') branch.cashBalance += delta;
        else branch.bankBalance += delta;
        await branch.save();
      }
    }

    if (expense.status === 'APPROVED') {
      const isCreditInflow = expense.amount < 0;
      await recordCashbookEntry({
        branchId: expense.branchId,
        transactionDate: expense.expenseDate,
        type: isCreditInflow ? 'CREDIT' : 'DEBIT',
        accountType: expense.paymentMethod,
        category: expense.category,
        amount: Math.abs(expense.amount),
        vNo: expense.billRef || '',
        relatedEntityType: 'EXPENSE',
        relatedEntityId: expense._id,
        description: expense.description || (isCreditInflow ? `Credit recovery for ${expense.category}` : `Expense for ${expense.category}`),
        createdById: req.user?.id
      });
    }
    if (wasApproved || expense.status === 'APPROVED') {
      invalidateLedgerCache(expense.branchId, expense.expenseDate);
    }

    res.json({ success: true, expense, message: 'Expense updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete expense (MAIN_ADMIN only)
router.delete('/:id', requireRole('MAIN_ADMIN'), async (req: Request, res: Response) => {
  try {
    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      res.status(404).json({ success: false, message: 'Expense not found' });
      return;
    }

    // Delete associated CashTransaction if exists
    const { CashTransaction } = await import('../models/CashTransaction');
    const { Branch } = await import('../models/Branch');

    await CashTransaction.deleteMany({
      $or: [
        { relatedEntityId: expense._id },
        { relatedEntityType: 'EXPENSE', vNo: expense.billRef || '__NO_REF__', amount: Math.abs(expense.amount), branchId: expense.branchId }
      ]
    });

    // Reverse branch balance if approved
    if (expense.status === 'APPROVED') {
      const branch = await Branch.findById(expense.branchId);
      if (branch) {
        const isCreditInflow = expense.amount < 0;
        const delta = isCreditInflow ? -Math.abs(expense.amount) : Math.abs(expense.amount);
        if (expense.paymentMethod === 'CASH') {
          branch.cashBalance += delta;
        } else {
          branch.bankBalance += delta;
        }
        await branch.save();
      }
    }

    await Expense.findByIdAndDelete(req.params.id);
    invalidateLedgerCache(expense.branchId);
    res.json({ success: true, message: `Expense of ₹${expense.amount} (${expense.category}) deleted successfully` });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
