import { Router, Request, Response } from 'express';
import { Expense } from '../models/Expense';
import { Branch } from '../models/Branch';
import { Settings } from '../models/Settings';
import { User } from '../models/User';
import { recordCashbookEntry } from '../services/cashbookService';
import { getNextVoucherNumber } from '../services/expenseService';
import { authenticate } from '../middleware/auth';
import { enforceBranchScope, requireRole } from '../middleware/roles';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);
router.use(requireRole('MAIN_ADMIN', 'BRANCH_MANAGER'));

router.get('/', async (req: Request, res: Response) => {
  try {
    const { branchId, category, startDate, endDate, status } = req.query;
    const query: any = {};

    if (req.user?.role !== 'MAIN_ADMIN') {
      query.branchId = req.user?.branchId;
    } else if (branchId && branchId !== 'undefined' && branchId !== 'null' && branchId !== '' && branchId !== 'ALL') {
      query.branchId = branchId;
    }

    if (category) query.category = category;
    if (status) query.status = status;

    if (startDate || endDate) {
      query.expenseDate = {};
      if (startDate) query.expenseDate.$gte = new Date(String(startDate));
      if (endDate) query.expenseDate.$lte = new Date(String(endDate));
    }

    const expenses = await Expense.find(query)
      .populate('branchId', 'name code')
      .populate('staffId', 'name username')
      .populate('approvedById', 'name')
      .sort({ expenseDate: -1 });

    const totalAmount = expenses.reduce((sum, e) => sum + e.amount, 0);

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
      status: req.user?.role === 'MAIN_ADMIN' || req.user?.role === 'BRANCH_MANAGER' ? 'APPROVED' : 'PENDING',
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
    }

    res.status(201).json({ success: true, expense });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Approve pending staff expense claim
router.put('/:id/approve', requireRole('MAIN_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      res.status(404).json({ success: false, message: 'Expense not found' });
      return;
    }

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
      relatedEntityType: 'EXPENSE',
      relatedEntityId: expense._id,
      description: `Approved ${isCreditInflow ? 'recovery credit' : 'expense'}: ${expense.description}`,
      createdById: req.user?.id
    });

    res.json({ success: true, expense, message: 'Expense approved and cashbook updated' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Update expense (Manager & Admin - all fields)
router.put('/:id', requireRole('MAIN_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      res.status(404).json({ success: false, message: 'Expense not found' });
      return;
    }

    if (req.user?.role !== 'MAIN_ADMIN' && String(expense.branchId) !== String(req.user?.branchId)) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }

    const { category, amount, billRef, description, travelKM, fuelRate, staffId, staffName, paymentMethod, status } = req.body;
    if (category) expense.category = category;
    if (amount !== undefined) expense.amount = Number(amount);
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
    if (status) expense.status = status;

    await expense.save();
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
    res.json({ success: true, message: `Expense of ₹${expense.amount} (${expense.category}) deleted successfully` });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
