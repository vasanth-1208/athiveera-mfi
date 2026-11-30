import { Router, Request, Response } from 'express';
import { BranchTransfer } from '../models/BranchTransfer';
import { Branch } from '../models/Branch';
import { CashTransaction } from '../models/CashTransaction';
import { Counter } from '../models/Counter';
import { recordBranchTransferTransactions } from '../services/cashbookService';
import { invalidateLedgerCache } from './cashbookRoutes';
import { getMadathukulamConnection, withTenant } from '../config/tenantContext';
import { authenticate } from '../middleware/auth';
import { resolveScopedBranchId } from '../utils/branchScope';
import { enforceBranchScope, requirePageAccess, requireRole } from '../middleware/roles';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);
router.use(requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'));
router.use(requirePageAccess('transfers'));

async function getNextTransferNumber(): Promise<string> {
  return withTenant('PL', async () => {
    const existing = await Counter.findById('branchTransferNumber');
    if (!existing) {
      const latest = await BranchTransfer.findOne({ transferNumber: /^ATH-TRF-\d+$/ })
        .sort({ transferNumber: -1 })
        .select('transferNumber')
        .lean();
      const match = latest?.transferNumber?.match(/\d+$/);
      const maxSeq = Math.max(match ? parseInt(match[0], 10) : 0, await BranchTransfer.countDocuments());
      await Counter.updateOne(
        { _id: 'branchTransferNumber' },
        { $setOnInsert: { seq: maxSeq } },
        { upsert: true }
      );
    }
    const counter = await Counter.findByIdAndUpdate(
      'branchTransferNumber',
      { $inc: { seq: 1 } },
      { upsert: true, new: true }
    );
    return `ATH-TRF-${String(counter.seq).padStart(5, '0')}`;
  });
}

router.get('/', async (req: Request, res: Response) => {
  try {
    const targetBranchId = resolveScopedBranchId(req, req.query.branchId);
    const query: any = {};
    if (targetBranchId) {
      query.$or = [
        { sourceBranchId: targetBranchId },
        { destinationBranchId: targetBranchId }
      ];
    }

    const fetchFromTenant = () =>
      BranchTransfer.find(query)
        .populate('sourceBranchId', 'name code')
        .populate('destinationBranchId', 'name code')
        .populate('createdById', 'name username')
        .sort({ transferDate: -1 })
        .lean();

    const plTransfers = await withTenant('PL', fetchFromTenant);
    const mdTransfers = getMadathukulamConnection() ? await withTenant('MD', fetchFromTenant) : [];

    const seen = new Set<string>();
    const transfers = [...plTransfers, ...mdTransfers]
      .filter((t: any) => {
        const key = String(t._id || t.transferNumber);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a: any, b: any) => new Date(b.transferDate || 0).getTime() - new Date(a.transferDate || 0).getTime());

    res.json({ success: true, transfers });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { sourceBranchId, destinationBranchId, amount, accountType = 'CASH', purpose, transferDate } = req.body;
    const transferAmt = parseFloat(amount);

    if (!sourceBranchId || !destinationBranchId || isNaN(transferAmt) || transferAmt <= 0) {
      res.status(400).json({ success: false, message: 'Valid source, destination, and amount are required' });
      return;
    }

    if (String(sourceBranchId) === String(destinationBranchId)) {
      res.status(400).json({ success: false, message: 'Source and destination branches must be different' });
      return;
    }

    // Branch authorization check: non-MAIN_ADMIN can only initiate outgoing transfers from their own branch
    if (req.user?.role !== 'MAIN_ADMIN' && String(sourceBranchId) !== String(req.user?.branchId)) {
      res.status(403).json({ success: false, message: 'Forbidden: You can only record outgoing transfers from your assigned branch' });
      return;
    }

    const transferNumber = await getNextTransferNumber();

    const transfer = await BranchTransfer.create({
      transferNumber,
      sourceBranchId,
      destinationBranchId,
      transferDate: transferDate ? new Date(transferDate) : new Date(),
      amount: transferAmt,
      accountType,
      purpose: purpose || 'Inter-branch cash settlement',
      status: 'COMPLETED',
      createdById: req.user?.id
    });

    // Execute linked double-entry cashbook movement
    await recordBranchTransferTransactions(
      sourceBranchId,
      destinationBranchId,
      transferAmt,
      accountType,
      transfer._id,
      req.user?.id || null,
      purpose || 'Inter-branch transfer',
      transfer.transferDate,
      transfer.transferNumber
    );
    invalidateLedgerCache(sourceBranchId, transfer.transferDate);
    invalidateLedgerCache(destinationBranchId, transfer.transferDate);

    res.status(201).json({ success: true, transfer, message: 'Branch transfer completed with dual ledger entries' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Update branch transfer (Admin & Manager - all fields)
router.put('/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const transfer = await BranchTransfer.findById(req.params.id);
    if (!transfer) {
      res.status(404).json({ success: false, message: 'Branch transfer not found' });
      return;
    }

    // Branch authorization check: non-MAIN_ADMIN can only edit outgoing transfers from their own branch
    if (req.user?.role !== 'MAIN_ADMIN' && String(transfer.sourceBranchId) !== String(req.user?.branchId)) {
      res.status(403).json({ success: false, message: 'Forbidden: You can only edit transfers initiated from your branch' });
      return;
    }

    const {
      sourceBranchId,
      destinationBranchId,
      amount,
      accountType,
      purpose,
      transferDate,
      status
    } = req.body;

    const newAmount = amount !== undefined ? parseFloat(amount) : transfer.amount;
    const newSourceId = sourceBranchId || transfer.sourceBranchId;
    const newDestId = destinationBranchId || transfer.destinationBranchId;
    const newAccountType = accountType || transfer.accountType || 'CASH';
    const newStatus = status || transfer.status || 'COMPLETED';

    if (isNaN(newAmount) || newAmount <= 0) {
      res.status(400).json({ success: false, message: 'Transfer amount must be greater than zero' });
      return;
    }

    if (req.user?.role !== 'MAIN_ADMIN' && String(newSourceId) !== String(req.user?.branchId)) {
      res.status(403).json({ success: false, message: 'Forbidden: Sending branch must be your assigned branch' });
      return;
    }

    if (String(newSourceId) === String(newDestId)) {
      res.status(400).json({ success: false, message: 'Source and destination branches must be different' });
      return;
    }

    const prevSourceId = transfer.sourceBranchId;
    const prevDestId = transfer.destinationBranchId;
    const prevTransferDate = transfer.transferDate;

    // 1. Reverse previous ledger effect if old status was COMPLETED
    if (transfer.status === 'COMPLETED') {
      const oldSource = await Branch.findById(prevSourceId);
      if (oldSource) {
        if (transfer.accountType === 'CASH') oldSource.cashBalance += transfer.amount;
        else oldSource.bankBalance += transfer.amount;
        await oldSource.save();
      }

      const oldDest = await Branch.findById(prevDestId);
      if (oldDest) {
        if (transfer.accountType === 'CASH') oldDest.cashBalance -= transfer.amount;
        else oldDest.bankBalance -= transfer.amount;
        await oldDest.save();
      }

      await Promise.all([
        withTenant(String(prevSourceId), () =>
          CashTransaction.deleteMany({ relatedEntityType: 'BRANCH_TRANSFER', relatedEntityId: transfer._id })
        ),
        withTenant(String(prevDestId), () =>
          CashTransaction.deleteMany({ relatedEntityType: 'BRANCH_TRANSFER', relatedEntityId: transfer._id })
        )
      ]);
      invalidateLedgerCache(prevSourceId, prevTransferDate);
      invalidateLedgerCache(prevDestId, prevTransferDate);
    }

    // 2. Update transfer record
    transfer.sourceBranchId = newSourceId;
    transfer.destinationBranchId = newDestId;
    transfer.amount = newAmount;
    transfer.accountType = newAccountType;
    if (purpose !== undefined) transfer.purpose = purpose;
    if (transferDate) transfer.transferDate = new Date(transferDate);
    transfer.status = newStatus;
    await transfer.save();

    // 3. Re-apply ledger effect if new status is COMPLETED
    if (newStatus === 'COMPLETED') {
      await recordBranchTransferTransactions(
        transfer.sourceBranchId,
        transfer.destinationBranchId,
        transfer.amount,
        transfer.accountType,
        transfer._id,
        req.user?.id || null,
        transfer.purpose || 'Inter-branch transfer',
        transfer.transferDate,
        transfer.transferNumber
      );
      invalidateLedgerCache(transfer.sourceBranchId, transfer.transferDate);
      invalidateLedgerCache(transfer.destinationBranchId, transfer.transferDate);
    }

    const populated = await BranchTransfer.findById(transfer._id)
      .populate('sourceBranchId', 'name code')
      .populate('destinationBranchId', 'name code')
      .populate('createdById', 'name username');

    res.json({
      success: true,
      transfer: populated,
      message: 'Branch transfer updated and ledger synchronized successfully'
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete branch transfer (Admin & Manager - mirrors Expenses deletion)
router.delete('/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const transfer = await BranchTransfer.findById(req.params.id);
    if (!transfer) {
      res.status(404).json({ success: false, message: 'Branch transfer not found' });
      return;
    }

    if (req.user?.role !== 'MAIN_ADMIN' && String(transfer.sourceBranchId) !== String(req.user?.branchId)) {
      res.status(403).json({ success: false, message: 'Forbidden: You can only delete transfers initiated from your branch' });
      return;
    }

    // 1. Reverse ledger effect if status was COMPLETED
    if (transfer.status === 'COMPLETED') {
      const sourceBranch = await Branch.findById(transfer.sourceBranchId);
      if (sourceBranch) {
        if (transfer.accountType === 'CASH') sourceBranch.cashBalance += transfer.amount;
        else sourceBranch.bankBalance += transfer.amount;
        await sourceBranch.save();
      }

      const destBranch = await Branch.findById(transfer.destinationBranchId);
      if (destBranch) {
        if (transfer.accountType === 'CASH') destBranch.cashBalance -= transfer.amount;
        else destBranch.bankBalance -= transfer.amount;
        await destBranch.save();
      }

      await Promise.all([
        withTenant(String(transfer.sourceBranchId), () =>
          CashTransaction.deleteMany({ relatedEntityType: 'BRANCH_TRANSFER', relatedEntityId: transfer._id })
        ),
        withTenant(String(transfer.destinationBranchId), () =>
          CashTransaction.deleteMany({ relatedEntityType: 'BRANCH_TRANSFER', relatedEntityId: transfer._id })
        )
      ]);
      invalidateLedgerCache(transfer.sourceBranchId, transfer.transferDate);
      invalidateLedgerCache(transfer.destinationBranchId, transfer.transferDate);
    }

    await BranchTransfer.findByIdAndDelete(req.params.id);

    res.json({
      success: true,
      message: `Branch transfer ${transfer.transferNumber} of ₹${transfer.amount.toLocaleString('en-IN')} deleted and ledger reversed successfully`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
