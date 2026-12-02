import { Router, Request, Response } from 'express';
import { FollowUp } from '../models/FollowUp';
import { Loan } from '../models/Loan';
import { Installment } from '../models/Installment';
import { Customer } from '../models/Customer';
import { Group } from '../models/Group';
import { Branch } from '../models/Branch';
import { Payment } from '../models/Payment';
import { recordCashbookEntry } from '../services/cashbookService';
import { getNextReceiptNumber } from '../services/receiptService';
import { getPendingOverdueRegister, PendingOverdueSummary } from '../services/pendingService';
import { invalidateLedgerCache } from './cashbookRoutes';
import { invalidateDashboardCache } from './dashboardRoutes';
import { withTenant } from '../config/tenantContext';
import { authenticate } from '../middleware/auth';
import { assertOwnBranch, enforceBranchScope, requirePageAccess, requireRole } from '../middleware/roles';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);
router.use(requirePageAccess('pending'));

// Get pending overdue register
router.get('/', async (req: Request, res: Response) => {
  try {
    const { weekday, branchId, status = 'PENDING', search } = req.query;

    const targetBranchId = (req.user?.role !== 'MAIN_ADMIN' && req.user?.role !== 'BRANCH_ADMIN')
      ? req.user?.branchId
      : (branchId && branchId !== 'undefined' && branchId !== 'null' && branchId !== '' && branchId !== 'ALL' ? branchId : undefined);

    let followUps: any[];
    let summary: PendingOverdueSummary;

    if (targetBranchId) {
      const result = await withTenant(String(targetBranchId), () => getPendingOverdueRegister({
        branchId: targetBranchId,
        weekday: weekday as string,
        status: status as string,
        search: search as string
      }));
      followUps = result.followUps;
      summary = result.summary;
    } else {
      // Consolidated across all operating clusters
      const [plResult, mdResult] = await Promise.all([
        withTenant('PL', () => getPendingOverdueRegister({
          branchId: undefined,
          weekday: weekday as string,
          status: status as string,
          search: search as string
        })),
        withTenant('MD', () => getPendingOverdueRegister({
          branchId: undefined,
          weekday: weekday as string,
          status: status as string,
          search: search as string
        }))
      ]);

      followUps = [...plResult.followUps, ...mdResult.followUps];
      summary = {
        totalActualPending: (plResult.summary?.totalActualPending || 0) + (mdResult.summary?.totalActualPending || 0),
        totalSavings: (plResult.summary?.totalSavings || 0) + (mdResult.summary?.totalSavings || 0),
        totalBalancePending: (plResult.summary?.totalBalancePending || 0) + (mdResult.summary?.totalBalancePending || 0),
        totalCustomerKnown: (plResult.summary?.totalCustomerKnown || 0) + (mdResult.summary?.totalCustomerKnown || 0),
        totalRecords: (plResult.summary?.totalRecords || 0) + (mdResult.summary?.totalRecords || 0),
        totalOverdueCount: (plResult.summary?.totalOverdueCount || 0) + (mdResult.summary?.totalOverdueCount || 0),
        totalBadDebtsCount: (plResult.summary?.totalBadDebtsCount || 0) + (mdResult.summary?.totalBadDebtsCount || 0),
        totalBadDebtsAmount: (plResult.summary?.totalBadDebtsAmount || 0) + (mdResult.summary?.totalBadDebtsAmount || 0),
        summaryByDay: {}
      };

      const days = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY', 'MONTHLY'];
      for (const d of days) {
        const plDay = plResult.summary?.summaryByDay?.[d] || { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 };
        const mdDay = mdResult.summary?.summaryByDay?.[d] || { actualTotal: 0, savingsTotal: 0, balanceTotal: 0, count: 0 };
        summary.summaryByDay[d] = {
          actualTotal: (plDay.actualTotal || 0) + (mdDay.actualTotal || 0),
          savingsTotal: (plDay.savingsTotal || 0) + (mdDay.savingsTotal || 0),
          balanceTotal: (plDay.balanceTotal || 0) + (mdDay.balanceTotal || 0),
          count: (plDay.count || 0) + (mdDay.count || 0)
        };
      }
    }

    res.json({
      success: true,
      followUps,
      summary
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Record follow-up remark, promise date, payment recovery, and status update
router.post('/follow-up', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER', 'COLLECTION_STAFF'), async (req: Request, res: Response) => {
  try {
    const { id, remarks, nextFollowUpDate, status = 'OVERDUE', actionTaken, amountPaidNow = 0, paymentMethod = 'CASH' } = req.body;
    if (!id || !remarks) {
      res.status(400).json({ success: false, message: 'ID and remarks are required' });
      return;
    }

    let followUp = await FollowUp.findById(id);
    if (!followUp) {
      followUp = await FollowUp.findOne({ $or: [{ loanId: id }, { customerId: id }] });
    }

    let loan: any = null;
    if (followUp?.loanId) {
      loan = await Loan.findById(followUp.loanId).populate('customerId').populate('groupId');
    } else {
      loan = await Loan.findById(id).populate('customerId').populate('groupId');
    }

    if (loan && !assertOwnBranch(req, res, loan.branchId)) return;
    if (!loan && (followUp as any)?.branchId && !assertOwnBranch(req, res, (followUp as any).branchId)) return;

    if (!followUp && loan) {
      const c: any = loan.customerId;
      const g: any = loan.groupId;
      followUp = new FollowUp({
        branchId: loan.branchId,
        loanId: loan._id,
        customerId: c?._id,
        customerName: c?.name || 'Borrower',
        customerPhone: c?.phone || c?.mobileNumber || '',
        groupId: g?._id || loan.groupId,
        groupName: g?.name || 'Group',
        collectionDay: g?.collectionDay || 'TUESDAY',
        actualPending: 0,
        status: 'PENDING',
        history: []
      });
    }

    if (!followUp) {
      res.status(404).json({ success: false, message: 'Follow-up or loan record not found' });
      return;
    }

    const payAmt = Number(amountPaidNow);
    let paymentRecord: any = null;

    if (loan && !isNaN(payAmt) && payAmt > 0) {
      const paymentDate = new Date(); // Physical cash received today

      // Find overdue / pending installments in sequence
      const targetInsts = await Installment.find({
        loanId: loan._id,
        status: { $in: ['OVERDUE', 'PARTIAL', 'PENDING', 'BAD_DEBT'] }
      }).sort({ installmentNumber: 1 });

      let rem = payAmt;
      const allocations: any[] = [];
      let totalAllocatedP = 0;
      let totalAllocatedI = 0;

      for (const inst of targetInsts) {
        if (rem <= 0) break;
        const due = inst.balanceAmount;
        const alloc = Math.min(rem, due);
        const prevPaid = inst.paidAmount || 0;
        inst.paidAmount += alloc;
        inst.balanceAmount -= alloc;
        rem -= alloc;

        if (inst.balanceAmount <= 0) {
          inst.status = 'PAID';
          inst.paidDate = paymentDate;
        } else {
          inst.status = 'PARTIAL';
        }
        await inst.save();

        const prevP = Math.min(prevPaid, inst.allocatedPrincipal || 0);
        const prevI = Math.min(Math.max(0, prevPaid - prevP), inst.allocatedInterest || 0);
        const prevS = Math.min(Math.max(0, prevPaid - prevP - prevI), inst.allocatedSavings || 0);

        const capP = Math.max(0, (inst.allocatedPrincipal || 0) - prevP);
        const capI = Math.max(0, (inst.allocatedInterest || 0) - prevI);
        const capS = Math.max(0, (inst.allocatedSavings || 0) - prevS);

        let principalPortion = Math.min(alloc, capP);
        let r = alloc - principalPortion;
        const interestPortion = Math.min(r, capI);
        r -= interestPortion;
        const savingsPortion = Math.min(r, capS);
        r -= savingsPortion;
        if (r > 0) principalPortion += r;

        totalAllocatedP += principalPortion;
        totalAllocatedI += interestPortion;

        allocations.push({
          installmentId: inst._id,
          installmentNumber: inst.installmentNumber,
          amount: alloc,
          principalPortion,
          interestPortion,
          savingsPortion
        });
      }

      // Generate unique collision-proof receipt with atomic retry
      let attempts = 0;
      while (attempts < 5) {
        try {
          const loanBranch = await Branch.findById(loan.branchId);
          const receiptNumber = await getNextReceiptNumber(loanBranch?.code || 'PL');
          paymentRecord = await Payment.create({
            receiptNumber,
            loanId: loan._id,
            customerId: loan.customerId,
            groupId: loan.groupId,
            branchId: loan.branchId,
            collectorId: req.user?.id,
            paymentDate,
            amount: payAmt,
            paymentMethod,
            remarks: `Delinquency Recovery: ${remarks}`,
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

      // Update loan balance using waterfall-allocated Principal & Interest
      loan.totalPaid += payAmt;
      loan.outstandingTotal = Math.max(0, loan.outstandingTotal - payAmt);
      loan.outstandingInterest = Math.max(0, loan.outstandingInterest - totalAllocatedI);
      loan.outstandingPrincipal = Math.max(0, loan.outstandingPrincipal - totalAllocatedP);

      const remainingOverdueCount = await Installment.countDocuments({
        loanId: loan._id,
        status: 'OVERDUE',
        balanceAmount: { $gt: 0 }
      });

      if (loan.outstandingTotal <= 0) {
        loan.status = 'CLOSED';
        loan.closedDate = paymentDate;
      } else if (remainingOverdueCount === 0) {
        loan.status = 'ACTIVE';
      }
      await loan.save();

      // Record cashbook inflow for TODAY
      await recordCashbookEntry({
        branchId: loan.branchId,
        transactionDate: paymentDate,
        type: 'CREDIT',
        accountType: paymentMethod === 'CASH' ? 'CASH' : 'BANK',
        category: `${followUp.groupName || 'OVERDUE'} RECOVERY RECEIVED`,
        amount: payAmt,
        vNo: paymentRecord.receiptNumber,
        relatedEntityType: 'COLLECTION',
        relatedEntityId: paymentRecord._id,
        description: `Delinquency recovery receipt ${paymentRecord.receiptNumber} (${paymentMethod}). Remarks: ${remarks}`,
        createdById: req.user?.id
      });
      invalidateLedgerCache(loan.branchId, paymentDate);

      // Reduce follow-up actualPending
      if (followUp.actualPending) {
        followUp.actualPending = Math.max(0, followUp.actualPending - payAmt);
      }
    }

    followUp.remarks = remarks;
    if (nextFollowUpDate) {
      followUp.nextFollowUpDate = new Date(nextFollowUpDate);
    }
    
    // Set status
    if (status === 'BAD_DEBT') {
      followUp.status = 'BAD_DEBT';
      if (loan) {
        loan.status = 'BAD_DEBT';
        await loan.save();
        await Installment.updateMany(
          { loanId: loan._id, status: { $in: ['OVERDUE', 'PENDING', 'PARTIAL'] } },
          { $set: { status: 'BAD_DEBT' } }
        );
      }
    } else if (status === 'RESOLVED' || (followUp.actualPending === 0 && payAmt > 0)) {
      followUp.status = 'RESOLVED';
    } else if (status === 'PARTIAL' || (payAmt > 0 && followUp.actualPending > 0)) {
      followUp.status = 'PARTIAL';
    } else if (status === 'OVERDUE') {
      followUp.status = 'OVERDUE';
      if (loan && loan.status === 'BAD_DEBT') {
        loan.status = 'OVERDUE';
        await loan.save();
        await Installment.updateMany(
          { loanId: loan._id, status: 'BAD_DEBT' },
          { $set: { status: 'OVERDUE' } }
        );
      }
    } else {
      followUp.status = 'PENDING';
    }

    followUp.history.push({
      date: new Date(),
      remarks: remarks + (payAmt > 0 ? ` (Collected ₹${payAmt})` : ''),
      staffName: req.user?.name || 'Staff',
      actionTaken: payAmt > 0 
        ? `Collected ₹${payAmt} on field recovery` 
        : (actionTaken || (status === 'BAD_DEBT' ? 'Moved account to Bad Debts' : 'Follow-up visit'))
    });

    await followUp.save();
    invalidateDashboardCache(loan?.branchId || (followUp as any)?.branchId);

    res.json({
      success: true,
      followUp,
      payment: paymentRecord,
      message: payAmt > 0 ? `Collected ₹${payAmt} and updated follow-up record` : 'Follow-up remarks saved'
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
