import { Router, Request, Response } from 'express';
import { Group } from '../models/Group';
import { Customer } from '../models/Customer';
import { Loan } from '../models/Loan';
import { Counter } from '../models/Counter';
import { authenticate } from '../middleware/auth';
import { assertOwnBranch, enforceBranchScope, requireRole } from '../middleware/roles';
import { withTenant } from '../config/tenantContext';
import { attachBranchRef, findTenantForId, mapAcrossBranches, resolveScopedBranchId } from '../utils/branchScope';
import { invalidateDashboardCache } from './dashboardRoutes';

const router = Router();

router.use(authenticate);
router.use(enforceBranchScope);

router.get('/', async (req: Request, res: Response) => {
  try {
    const { collectionDay, status, branchId, search } = req.query;
    const targetBranchId = resolveScopedBranchId(req, branchId);
    const baseQuery: any = {};

    if (collectionDay) baseQuery.collectionDay = collectionDay;
    if (status) baseQuery.status = status;
    if (search) {
      const escapedSearch = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      baseQuery.name = new RegExp(escapedSearch, 'i');
    }

    const perBranchGroups = await mapAcrossBranches(targetBranchId, async (branch) => {
      const query: any = { ...baseQuery };
      if (branch._id) query.branchId = branch._id;

      if (req.user?.role === 'COLLECTION_STAFF') {
        query.status = { $ne: 'CLOSED' };

        const staffId = req.user?.id || req.user?._id;
        const staffUsername = req.user?.username || '';
        const staffName = req.user?.name || '';
        const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const nameParts = staffName.split(' ').filter(Boolean);
        const nameRegexes = [
          ...(staffUsername ? [new RegExp(`^${esc(staffUsername)}$`, 'i')] : []),
          ...(staffName ? [new RegExp(`^${esc(staffName)}$`, 'i')] : []),
          ...nameParts.map(p => new RegExp(`^${esc(p)}$`, 'i'))
        ];

        const assignedLoanGroupIds = await Loan.find({
          $or: [
            { assignedStaffId: staffId },
            { assignedStaffName: { $in: nameRegexes } }
          ],
          status: { $in: ['ACTIVE', 'OVERDUE'] }
        }).distinct('groupId');

        query.$or = [
          { staffId: staffId },
          { staffName: { $in: nameRegexes } },
          { _id: { $in: assignedLoanGroupIds } }
        ];
      }

      const allGroups = await Group.find(query)
        .populate('branchId', 'name code')
        .populate('staffId', 'name')
        .populate('headCustomerId', 'name phone')
        .sort({ groupCode: 1 });

      const allGroupIds = allGroups.map(g => g._id);

      const [activeLoanGroupIds, loanGroupIdsWithLoans] = allGroupIds.length > 0
        ? await Promise.all([
            Loan.find({
              groupId: { $in: allGroupIds },
              status: { $in: ['ACTIVE', 'OVERDUE', 'BAD_DEBT'] },
              outstandingTotal: { $gt: 0 }
            }).distinct('groupId'),
            Loan.find({ groupId: { $in: allGroupIds } }).distinct('groupId')
          ])
        : [[], []];

      const activeGroupIdSet = new Set(activeLoanGroupIds.map(id => String(id)));
      const hasLoansGroupIdSet = new Set(loanGroupIdsWithLoans.map(id => String(id)));

      const groupsToUpdateClosed: any[] = [];
      const groupsToUpdateLive: any[] = [];

      const mapped = allGroups.map(g => {
        const gObj = attachBranchRef(g, branch);
        const gIdStr = String(g._id);

        let effectiveStatus = g.status || 'LIVE';
        if (hasLoansGroupIdSet.has(gIdStr)) {
          effectiveStatus = activeGroupIdSet.has(gIdStr) ? 'LIVE' : 'CLOSED';
        }

        gObj.status = effectiveStatus;
        if (g.status !== effectiveStatus) {
          if (effectiveStatus === 'CLOSED') groupsToUpdateClosed.push(g._id);
          else groupsToUpdateLive.push(g._id);
        }
        return gObj;
      });

      if (groupsToUpdateClosed.length > 0) {
        Group.updateMany({ _id: { $in: groupsToUpdateClosed } }, { status: 'CLOSED' }).catch(() => { });
      }
      if (groupsToUpdateLive.length > 0) {
        Group.updateMany({ _id: { $in: groupsToUpdateLive } }, { status: 'LIVE' }).catch(() => { });
      }

      return mapped;
    });

    const groups = perBranchGroups
      .flat()
      .sort((a: any, b: any) => (Number(a.groupCode || 0) - Number(b.groupCode || 0)) || String(a.name || '').localeCompare(String(b.name || '')));

    res.json({ success: true, groups });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/:id', async (req: Request, res: Response) => {
  try {
    let group = await Group.findById(req.params.id)
      .populate('branchId')
      .populate('staffId', 'name')
      .populate('headCustomerId');

    let resolvedTenant: 'PL' | 'MD' | null = null;
    if (!group) {
      const found = await findTenantForId(() =>
        Group.findById(req.params.id)
          .populate('branchId')
          .populate('staffId', 'name')
          .populate('headCustomerId')
      );
      if (found) {
        group = found.doc;
        resolvedTenant = found.tenant;
      }
    }

    if (!group) {
      res.status(404).json({ success: false, message: 'Group not found' });
      return;
    }

    const groupBranchId = String((group.branchId as any)?._id || group.branchId || '');
    if ((req.user?.role === 'COLLECTION_STAFF' || req.user?.role === 'BRANCH_MANAGER') && groupBranchId !== String(req.user?.branchId || '')) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }

    const tenantKey = resolvedTenant || groupBranchId || 'PL';
    const { loans, members } = await withTenant(tenantKey, async () => {
      const lList = await Loan.find({ groupId: group!._id })
        .populate('customerId')
        .populate('assignedStaffId', 'name')
        .sort({ createdAt: -1 });

      const loanCustomerIds = lList
        .map(l => (l.customerId?._id || l.customerId))
        .filter(Boolean);

      const mList = await Customer.find({
        $or: [
          { _id: { $in: loanCustomerIds } },
          { activeGroupId: group!._id }
        ]
      }).sort({ name: 1 });

      if (group!.totalMembers !== mList.length) {
        group!.totalMembers = mList.length;
        await group!.save();
      }
      return { loans: lList, members: mList };
    });

    let totalPrincipal = 0;
    let totalCollected = 0;
    let totalOutstanding = 0;

    loans.forEach(l => {
      totalPrincipal += l.principal;
      totalCollected += l.totalPaid;
      totalOutstanding += l.outstandingTotal;
    });

    // Dynamic Group Status: Closed if all loans are closed/settled; Live if at least 1 loan is active/overdue/bad_debt with balance
    const hasLiveLoans = loans.some(l =>
      (l.status === 'ACTIVE' || l.status === 'OVERDUE' || l.status === 'BAD_DEBT') && (l.outstandingTotal > 0)
    );
    const effectiveStatus = (loans.length > 0 && !hasLiveLoans) ? 'CLOSED' : 'LIVE';

    if (group.status !== effectiveStatus) {
      group.status = effectiveStatus;
      await group.save();
    }

    res.json({
      success: true,
      group,
      members,
      loans,
      summary: {
        totalMembers: members.length,
        totalLoans: loans.length,
        totalPrincipal,
        totalCollected,
        totalOutstanding
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const { name, collectionDay, area, staffName, headName, headPhone, cycle } = req.body;
    if (!name || !collectionDay) {
      res.status(400).json({ success: false, message: 'Name and collectionDay are required' });
      return;
    }

    const branchId = req.user?.role === 'MAIN_ADMIN' ? (req.body.branchId || req.user?.branchId) : req.user?.branchId;
    if (!branchId) {
      res.status(400).json({ success: false, message: 'Branch ID is required' });
      return;
    }

    const counterId = `groupCode_${String(branchId)}`;
    const existingCounter = await Counter.findById(counterId);
    if (!existingCounter) {
      const highestGroup = await Group.findOne({ branchId }).sort({ groupCode: -1 }).lean();
      await Counter.updateOne(
        { _id: counterId },
        { $setOnInsert: { seq: highestGroup ? highestGroup.groupCode : 0 } },
        { upsert: true }
      );
    }
    const counter = await Counter.findByIdAndUpdate(
      counterId,
      { $inc: { seq: 1 } },
      { upsert: true, new: true }
    );
    const groupCode = counter.seq;

    const group = await Group.create({
      groupCode,
      name,
      branchId,
      headName: headName || '',
      headPhone: headPhone || '',
      collectionDay,
      area: area || '',
      staffName: staffName || '',
      cycle: cycle || 1,
      status: 'LIVE'
    });

    invalidateDashboardCache(group.branchId);
    res.status(201).json({ success: true, group });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), async (req: Request, res: Response) => {
  try {
    const group = await Group.findById(req.params.id);
    if (!group) {
      res.status(404).json({ success: false, message: 'Group not found' });
      return;
    }

    if (!assertOwnBranch(req, res, group.branchId)) return;

    const { name, groupCode, collectionDay, area, staffId, staffName, headName, headPhone, status, cycle } = req.body;
    if (groupCode !== undefined && Number(groupCode) !== group.groupCode) {
      const dupCode = await Group.findOne({ branchId: group.branchId, groupCode: Number(groupCode), _id: { $ne: group._id } }).lean();
      if (dupCode) {
        res.status(400).json({ success: false, message: `Group Code #${groupCode} already exists in this branch (${dupCode.name})` });
        return;
      }
      group.groupCode = Number(groupCode);
    }
    if (name) group.name = name;
    if (collectionDay) group.collectionDay = collectionDay;
    if (area !== undefined) group.area = area;
    if (staffId !== undefined) group.staffId = staffId || null;
    if (staffName !== undefined) group.staffName = staffName;
    if (headName !== undefined) group.headName = headName;
    if (headPhone !== undefined) group.headPhone = headPhone;
    if (status) group.status = status;
    if (cycle !== undefined) group.cycle = Number(cycle);

    await group.save();

    // Propagate updated group fields onto Loan documents
    const loanUpdate: any = {};
    if (name) loanUpdate.groupName = group.name;
    if (groupCode !== undefined) loanUpdate.groupCode = group.groupCode;
    if (collectionDay) loanUpdate.collectionDay = group.collectionDay;
    if (staffId !== undefined) loanUpdate.assignedStaffId = group.staffId;
    if (staffName !== undefined) loanUpdate.assignedStaffName = group.staffName;
    if (Object.keys(loanUpdate).length > 0) {
      await Loan.updateMany({ groupId: group._id }, { $set: loanUpdate });
    }

    invalidateDashboardCache(group.branchId);
    res.json({ success: true, group, message: 'Group details updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete group (MAIN_ADMIN only)
router.delete('/:id', requireRole('MAIN_ADMIN'), async (req: Request, res: Response) => {
  try {
    const group = await Group.findById(req.params.id);
    if (!group) {
      res.status(404).json({ success: false, message: 'Group not found' });
      return;
    }
    if (!assertOwnBranch(req, res, group.branchId)) return;

    const hasLoans = await Loan.exists({ groupId: group._id });
    if (hasLoans) {
      res.status(400).json({
        success: false,
        message: `Cannot delete group "${group.name}" (#${group.groupCode}) because it has linked loan records.`
      });
      return;
    }

    await Customer.updateMany({ activeGroupId: group._id }, { $set: { activeGroupId: null } });
    await Group.findByIdAndDelete(req.params.id);
    invalidateDashboardCache(group.branchId);
    res.json({ success: true, message: `Group ${group.name} deleted successfully` });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
