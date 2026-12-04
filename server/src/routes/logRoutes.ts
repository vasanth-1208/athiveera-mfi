import { Router, Request, Response } from 'express';
import { authenticate } from '../middleware/auth';
import {
  assertBranchActionPermission,
  enforceBranchScope,
  requirePagePermission
} from '../middleware/roles';
import { AuditLog } from '../models/AuditLog';
import { findTenantForId, mapAcrossUserBranches, resolveScopedBranchId } from '../utils/branchScope';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);

// View Audit Logs (Manager, Branch Admin, Main Admin — never editable by anyone)
router.get('/', requirePagePermission('logs', 'VIEW'), async (req: Request, res: Response) => {
  try {
    const targetBranchId = resolveScopedBranchId(req, req.query.branchId, 'logs');
    const search = String(req.query.search || '').trim();
    const limit = Math.min(300, Math.max(20, parseInt(String(req.query.limit || '150'), 10) || 150));

    const branchLists = await mapAcrossUserBranches(req, targetBranchId, 'logs', async (branch) => {
      const query: any = {};
      if (branch._id) query.branchId = branch._id;
      if (search) {
        const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        query.$or = [
          { receiptNumber: regex },
          { loanNumber: regex },
          { customerName: regex },
          { collectorName: regex },
          { requestedByName: regex },
          { approvedByName: regex },
          { groupName: regex },
          { reason: regex }
        ];
      }
      return AuditLog.find(query).sort({ createdAt: -1 }).limit(limit).lean();
    });

    const logs = branchLists
      .flat()
      .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, limit);

    res.json({ success: true, logs });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete Audit Log entry — STRICTLY ADMIN ONLY (MAIN_ADMIN / BRANCH_ADMIN; managers & staff can ONLY view)
router.delete('/:id', requirePagePermission('logs', 'DELETE'), async (req: Request, res: Response) => {
  try {
    const userRole = req.user?.role;
    if (userRole !== 'MAIN_ADMIN' && userRole !== 'BRANCH_ADMIN') {
      res.status(403).json({
        success: false,
        message: 'Only Admin can delete audit log entries. Managers and staff have read-only access.'
      });
      return;
    }

    const located = await findTenantForId<any>(async () => AuditLog.findById(req.params.id));
    if (!located || !located.doc) {
      res.status(404).json({ success: false, message: 'Audit log entry not found' });
      return;
    }

    const logDoc: any = located.doc;
    if (!assertBranchActionPermission(req, res, 'logs', 'DELETE', logDoc.branchId)) return;

    await logDoc.deleteOne();
    res.json({ success: true, message: 'Audit log entry deleted permanently' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
