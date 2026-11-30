import { Router, Request, Response } from 'express';
import { ReportService } from '../services/reportService';
import { Loan } from '../models/Loan';
import { Payment } from '../models/Payment';
import { Expense } from '../models/Expense';
import { Group } from '../models/Group';
import { Branch } from '../models/Branch';
import { withTenant } from '../config/tenantContext';
import { authenticate } from '../middleware/auth';
import { enforceBranchScope, requirePageAccess, requireRole } from '../middleware/roles';
import { getPendingOverdueRegister } from '../services/pendingService';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);
router.use(requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'));
router.use(requirePageAccess('reports'));

const DISBURSED_LOAN_STATUSES = ['ACTIVE', 'OVERDUE', 'CLOSED', 'SETTLED', 'BAD_DEBT'];

const resolveBranchId = (req: Request, branchIdQuery?: any) => {
  if (req.user?.role !== 'MAIN_ADMIN' && req.user?.role !== 'BRANCH_ADMIN') {
    return req.user?.branchId;
  }
  if (
    branchIdQuery &&
    branchIdQuery !== 'undefined' &&
    branchIdQuery !== 'null' &&
    branchIdQuery !== '' &&
    branchIdQuery !== 'ALL'
  ) {
    return branchIdQuery;
  }
  return undefined;
};

// ==========================================
// 1. DAILY REPORTS (JSON & EXCEL)
// ==========================================
router.get('/daily', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const { startDate, endDate, date } = req.query as { startDate?: string; endDate?: string; date?: string };
    const result = await ReportService.compileDailyData({ branchId, startDate, endDate, date });
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/daily/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const buffer = await ReportService.generateDailyReport({
      branchId,
      date: req.query.date as string,
      startDate: req.query.startDate as string,
      endDate: req.query.endDate as string
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const filename = req.query.startDate && req.query.endDate
      ? `report_${req.query.startDate}_to_${req.query.endDate}.xlsx`
      : `daily_report_${req.query.date || Date.now()}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==========================================
// 2. WEEKLY REPORTS (JSON & EXCEL)
// ==========================================
router.get('/weekly', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const data = await ReportService.compileWeeklyData({ branchId });
    res.json({ success: true, ...data });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/weekly/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const buffer = await ReportService.generateWeeklyReport({ branchId });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=weekly_report_${Date.now()}.xlsx`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==========================================
// 3. MONTHLY REPORTS (JSON & EXCEL)
// ==========================================
router.get('/monthly', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const year = parseInt(req.query.year as string, 10) || undefined;
    const month = parseInt(req.query.month as string, 10) || undefined;
    const data = await ReportService.compileMonthlyData({ branchId, year, month });
    res.json({ success: true, ...data });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/monthly/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const year = parseInt(req.query.year as string) || istNow.getUTCFullYear();
    const month = parseInt(req.query.month as string) || (istNow.getUTCMonth() + 1);

    const buffer = await ReportService.generateMonthlyReport({ branchId, year, month });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=monthly_report_${year}_${month}_${Date.now()}.xlsx`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==========================================
// 4. PENDING EMI REPORTS (JSON & EXCEL)
// Canonical source: getPendingOverdueRegister
// ==========================================
router.get('/pending-emi', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const collectionDay = req.query.collectionDay as string;
    const search = req.query.search as string;
    const startDate = req.query.startDate as string;
    const endDate = req.query.endDate as string;

    const filterOpts = {
      branchId,
      weekday: collectionDay !== 'ALL' ? collectionDay : undefined,
      search,
      startDate,
      endDate
    };
    const result = branchId
      ? await withTenant(String(branchId), () => getPendingOverdueRegister(filterOpts))
      : await (async () => {
          const [plRes, mdRes] = await Promise.all([
            withTenant('PL', () => getPendingOverdueRegister({ ...filterOpts, branchId: undefined })),
            withTenant('MD', () => getPendingOverdueRegister({ ...filterOpts, branchId: undefined }))
          ]);
          return {
            followUps: [...plRes.followUps, ...mdRes.followUps],
            summary: {
              totalActualPending: (plRes.summary.totalActualPending || 0) + (mdRes.summary.totalActualPending || 0),
              totalBalancePending: (plRes.summary.totalBalancePending || 0) + (mdRes.summary.totalBalancePending || 0),
              totalSavings: (plRes.summary.totalSavings || 0) + (mdRes.summary.totalSavings || 0)
            }
          };
        })();

    const pendingList = result.followUps.map(f => ({
      id: f.id || f._id,
      loanNumber: f.loanNumber,
      customerName: f.customerName,
      groupName: f.groupName,
      collectionDay: f.collectionDay,
      phone: f.customerPhone,
      nomineePhone: f.nomineePhone || '-',
      overdueWeeks: f.overdueWeeks,
      actualPending: f.actualPending,
      customerKnown: f.customerKnown || f.actualPending,
      collector: f.staffName || 'Staff',
      remarks: f.remarks || 'Pending field follow-up',
      status: f.status
    }));

    const totalOverdueAmount = result.summary.totalActualPending;
    const highRiskCount = result.followUps.filter(p => typeof p.overdueWeeks === 'number' && p.overdueWeeks >= 3).length;

    res.json({
      success: true,
      summary: {
        totalBorrowers: pendingList.length,
        totalOverdueAmount,
        totalActualPending: result.summary.totalActualPending,
        totalBalancePending: result.summary.totalBalancePending,
        totalSavings: result.summary.totalSavings,
        highRiskCount
      },
      pendingList
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/pending-emi/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const buffer = await ReportService.generatePendingEmiReport({
      branchId,
      collectionDay: req.query.collectionDay as string,
      startDate: req.query.startDate as string,
      endDate: req.query.endDate as string
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const filename = req.query.startDate && req.query.endDate
      ? `pending_emi_${req.query.startDate}_to_${req.query.endDate}.xlsx`
      : `pending_emi_report_${Date.now()}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==========================================
// 5. PROFIT AND LOSS (JSON & EXCEL)
// ==========================================
router.get('/profit-loss', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const startDate = req.query.startDate as string;
    const endDate = req.query.endDate as string;

    const data = await ReportService.compileProfitLossData({
      branchId,
      startDate,
      endDate,
      forceRefresh: req.headers['x-force-refresh'] === '1'
    });

    res.json({
      success: true,
      branchName: data.branchName,
      periodLabel: data.periodLabel,
      maxWeeks: data.maxWeeks,
      weekMode: (data as any).weekMode,
      weekRanges: (data as any).weekRanges,
      revenue: data.summary.revenue,
      expenses: data.summary.expenses,
      netProfit: data.summary.netProfit,
      profitMargin: data.summary.profitMargin,
      summary: data.summary,
      totals: data.totals,
      pnlRows: data.pnlRows,
      expenseRows: data.expenseRows
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/profit-loss/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const buffer = await ReportService.generateProfitLossReport({
      branchId,
      startDate: req.query.startDate as string,
      endDate: req.query.endDate as string
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const filename = req.query.startDate && req.query.endDate
      ? `profit_loss_${req.query.startDate}_to_${req.query.endDate}.xlsx`
      : `profit_loss_${Date.now()}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/expenses/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const buffer = await ReportService.generateExpensesReport({
      branchId,
      startDate: req.query.startDate as string,
      endDate: req.query.endDate as string
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const filename = req.query.startDate && req.query.endDate
      ? `expenses_${req.query.startDate}_to_${req.query.endDate}.xlsx`
      : `expenses_${Date.now()}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==========================================
// 6. BRANCH WISE REPORTS (JSON & EXCEL)
// ==========================================
router.get('/branch-wise', async (req: Request, res: Response) => {
  try {
    const branchFilter: any = { active: true };
    if (req.user?.role !== 'MAIN_ADMIN' && req.user?.role !== 'BRANCH_ADMIN' && req.user?.branchId) {
      branchFilter._id = req.user.branchId;
    }
    const branches = await Branch.find(branchFilter).sort({ name: 1 });
    const branchStats: any[] = [];

    for (const b of branches) {
      await withTenant(String(b._id), async () => {
        const loans = await Loan.find({ branchId: b._id, status: { $in: DISBURSED_LOAN_STATUSES } });
        const payments = await Payment.find({ branchId: b._id, isReversed: false });
        const expenses = await Expense.find({ branchId: b._id, status: 'APPROVED' });
        const groups = await Group.find({ branchId: b._id });

        const activeLoans = loans.filter(l => l.status === 'ACTIVE' || l.status === 'OVERDUE');
        const disbursed = loans.reduce((sum, l) => sum + (l.principal || 0), 0);
        const collected = payments.reduce((sum, p) => sum + (p.amount || 0), 0);
        const outstanding = activeLoans.reduce((sum, l) => sum + (l.outstandingTotal || 0), 0);
        const overdueLoans = activeLoans.filter(l => l.status === 'OVERDUE');
        const overdueAmt = overdueLoans.reduce((sum, l) => sum + (l.outstandingTotal || 0), 0);
        const totalExp = expenses.reduce((sum, e) => sum + (e.amount || 0), 0);

        branchStats.push({
          branchId: b._id,
          code: b.code,
          name: b.name,
          address: b.address,
          phone: b.phone,
          cashBalance: b.cashBalance || 0,
          bankBalance: b.bankBalance || 0,
          groupsCount: groups.length,
          borrowersCount: activeLoans.length,
          disbursedAmount: disbursed,
          collectedAmount: collected,
          outstandingAmount: outstanding,
          overdueAmount: overdueAmt,
          overduePercent: outstanding > 0 ? Math.round((overdueAmt / outstanding) * 100) : 0,
          expensesAmount: totalExp,
          netBalance: collected - (disbursed + totalExp)
        });
      });
    }

    const consolidated = {
      totalBranches: branches.length,
      totalGroups: branchStats.reduce((sum, b) => sum + b.groupsCount, 0),
      totalBorrowers: branchStats.reduce((sum, b) => sum + b.borrowersCount, 0),
      totalDisbursed: branchStats.reduce((sum, b) => sum + b.disbursedAmount, 0),
      totalCollected: branchStats.reduce((sum, b) => sum + b.collectedAmount, 0),
      totalOutstanding: branchStats.reduce((sum, b) => sum + b.outstandingAmount, 0),
      totalOverdue: branchStats.reduce((sum, b) => sum + b.overdueAmount, 0),
      totalExpenses: branchStats.reduce((sum, b) => sum + b.expensesAmount, 0),
      totalCashBalance: branchStats.reduce((sum, b) => sum + b.cashBalance, 0),
      totalBankBalance: branchStats.reduce((sum, b) => sum + b.bankBalance, 0)
    };

    res.json({
      success: true,
      branches: branchStats,
      consolidated
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/branch-wise/export', async (_req: Request, res: Response) => {
  try {
    const buffer = await ReportService.generateBranchWiseReport();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=branch_wise_report_${Date.now()}.xlsx`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Legacy Excel Export Endpoints (Preserved for compatibility)
router.get('/collections/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const buffer = await ReportService.generateCollectionReport({
      branchId,
      startDate: req.query.startDate as string,
      endDate: req.query.endDate as string,
      collectionDay: req.query.collectionDay as string
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=collections_report_${Date.now()}.xlsx`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/portfolio/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const buffer = await ReportService.generateLoanPortfolioReport({ branchId });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=loan_portfolio_${Date.now()}.xlsx`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/pending/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const buffer = await ReportService.generatePendingReport({
      branchId,
      collectionDay: req.query.collectionDay as string
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=pending_report_${Date.now()}.xlsx`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/cashbook/export', async (req: Request, res: Response) => {
  try {
    const branchId = resolveBranchId(req, req.query.branchId);
    const buffer = await ReportService.generateCashbookReport({
      branchId,
      startDate: req.query.startDate as string,
      endDate: req.query.endDate as string
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=cashbook_ledger_${Date.now()}.xlsx`);
    res.send(buffer);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
