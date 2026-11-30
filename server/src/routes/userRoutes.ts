import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { User } from '../models/User';
import { authenticate, invalidateUserAuthCache } from '../middleware/auth';
import { requirePageAccess, requireRole } from '../middleware/roles';

const router = Router();

router.use(authenticate);

router.get('/', async (req: Request, res: Response) => {
  try {
    const query: any = {};
    if (req.user?.role !== 'MAIN_ADMIN' && req.user?.role !== 'BRANCH_ADMIN') {
      query.branchId = req.user?.branchId;
    } else if (req.query.branchId && req.query.branchId !== 'undefined' && req.query.branchId !== 'null' && req.query.branchId !== '' && req.query.branchId !== 'ALL') {
      query.branchId = req.query.branchId;
    }

    if (req.query.role) {
      query.role = req.query.role;
    }

    if (req.query.includeInactive === 'true') {
      if (req.query.active !== undefined) {
        query.active = req.query.active === 'true';
      }
    } else {
      // By default: ONLY active staff are returned anywhere across any tab or dropdown
      query.active = true;
    }

    const users = await User.find(query).select('-passwordHash').populate('branchId').sort({ name: 1 });
    res.json({ success: true, users });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), requirePageAccess('staff'), async (req: Request, res: Response) => {
  try {
    const { username, password, name, role, branchId, phone } = req.body;
    const cleanUsername = String(username || '').trim().toLowerCase();
    if (!cleanUsername || !password || !name || !role) {
      res.status(400).json({ success: false, message: 'Missing required user fields' });
      return;
    }

    if (req.user?.role !== 'MAIN_ADMIN') {
      if (role === 'MAIN_ADMIN' || role === 'BRANCH_ADMIN') {
        res.status(403).json({ success: false, message: 'Forbidden: Cannot create administrator accounts' });
        return;
      }
    }

    const existing = await User.findOne({ username: cleanUsername });
    if (existing) {
      res.status(400).json({ success: false, message: 'Username already in use' });
      return;
    }

    const cleanBranchId = branchId && String(branchId).trim() && String(branchId) !== 'null' && String(branchId) !== 'undefined'
      ? String(branchId).trim()
      : null;

    if (req.user?.role === 'MAIN_ADMIN' && role !== 'MAIN_ADMIN' && !cleanBranchId) {
      res.status(400).json({ success: false, message: 'Branch assignment is required for non-Main Admin accounts' });
      return;
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const effectiveBranchId = req.user?.role === 'MAIN_ADMIN'
      ? (role === 'MAIN_ADMIN' ? null : cleanBranchId)
      : req.user?.branchId;

    const user = await User.create({
      username: cleanUsername,
      passwordHash,
      name: String(name).trim(),
      role,
      branchId: effectiveBranchId,
      phone
    });

    res.status(201).json({
      success: true,
      user: {
        id: user._id,
        username: user.username,
        name: user.name,
        role: user.role,
        branchId: user.branchId,
        phone: user.phone
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Update allowedPages for all users with a specific role
router.put('/role-permissions', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), requirePageAccess('staff'), async (req: Request, res: Response) => {
  try {
    const { role, allowedPages, branchId } = req.body;
    if (!role || !Array.isArray(allowedPages)) {
      res.status(400).json({ success: false, message: 'Role and allowedPages array are required' });
      return;
    }

    if (req.user?.role !== 'MAIN_ADMIN') {
      if (role === 'MAIN_ADMIN' || role === 'BRANCH_ADMIN') {
        res.status(403).json({ success: false, message: 'Forbidden: Cannot edit administrator permissions' });
        return;
      }
    }

    const filteredPages = req.user?.role === 'MAIN_ADMIN'
      ? allowedPages
      : allowedPages.filter((p: string) => p !== 'branches' && p !== 'import');
    const sanitizedPages = filteredPages.length === 0 ? ['__NONE__'] : filteredPages;

    const filter: any = { role };
    if (req.user?.role !== 'MAIN_ADMIN') {
      filter.branchId = req.user?.branchId;
    } else if (branchId) {
      filter.branchId = branchId;
    }

    const result = await User.updateMany(filter, { $set: { allowedPages: sanitizedPages } });
    invalidateUserAuthCache();
    res.json({
      success: true,
      modifiedCount: result.modifiedCount,
      message: `Permissions updated for ${result.modifiedCount} user(s) with role ${role}`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.put('/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), requirePageAccess('staff'), async (req: Request, res: Response) => {
  try {
    const existing = await User.findById(req.params.id);
    if (!existing) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    if (req.user?.role !== 'MAIN_ADMIN') {
      const isSelf = String(existing._id) === String(req.user?.id || req.user?._id);
      if (String(existing.branchId) !== String(req.user?.branchId)) {
        res.status(403).json({ success: false, message: 'Forbidden: Cannot edit users outside your branch' });
        return;
      }
      if (existing.role === 'MAIN_ADMIN') {
        res.status(403).json({ success: false, message: 'Forbidden: Cannot edit Main Administrator' });
        return;
      }
      if (existing.role === 'BRANCH_ADMIN' && !isSelf) {
        res.status(403).json({ success: false, message: 'Forbidden: Cannot edit other Branch Administrator accounts' });
        return;
      }
    }

    const { username, name, role, branchId, phone, active, password, allowedPages } = req.body;
    const isSelf = String(existing._id) === String(req.user?.id || req.user?._id);
    const updates: any = {};
    if (username !== undefined) {
      const cleanUsername = String(username || '').trim().toLowerCase();
      if (!cleanUsername || /\s/.test(cleanUsername)) {
        res.status(400).json({ success: false, message: 'Valid username without spaces is required' });
        return;
      }
      if (cleanUsername !== existing.username) {
        const duplicate = await User.exists({ username: cleanUsername, _id: { $ne: existing._id } });
        if (duplicate) {
          res.status(400).json({ success: false, message: 'Username already in use' });
          return;
        }
        updates.username = cleanUsername;
      }
    }
    if (name) updates.name = String(name).trim();
    const effectiveRole = (role && req.user?.role === 'MAIN_ADMIN') ? role : existing.role;
    if (role && req.user?.role === 'MAIN_ADMIN') {
      updates.role = role;
      if (role !== existing.role && !Array.isArray(allowedPages)) {
        updates.allowedPages = [];
      }
    }
    if (branchId !== undefined && req.user?.role === 'MAIN_ADMIN') {
      const cleanBranchId = branchId && String(branchId).trim() && String(branchId) !== 'null' && String(branchId) !== 'undefined'
        ? String(branchId).trim()
        : null;
      if (effectiveRole !== 'MAIN_ADMIN' && !cleanBranchId) {
        res.status(400).json({ success: false, message: 'Branch assignment is required for non-Main Admin accounts' });
        return;
      }
      updates.branchId = effectiveRole === 'MAIN_ADMIN' ? null : cleanBranchId;
    }
    if (phone !== undefined) updates.phone = phone;
    if (active !== undefined && !isSelf) updates.active = active;
    if (Array.isArray(allowedPages)) {
      if (req.user?.role === 'MAIN_ADMIN') {
        updates.allowedPages = allowedPages.length === 0 ? ['__NONE__'] : allowedPages;
      } else if (!isSelf && (req.user?.role === 'BRANCH_ADMIN' || req.user?.role === 'BRANCH_MANAGER')) {
        const filtered = allowedPages.filter((p: string) => p !== 'branches' && p !== 'import');
        updates.allowedPages = filtered.length === 0 ? ['__NONE__'] : filtered;
      }
    }
    if (password) {
      const salt = await bcrypt.genSalt(10);
      updates.passwordHash = await bcrypt.hash(password, salt);
    }

    const user = await User.findByIdAndUpdate(req.params.id, updates, { new: true }).select('-passwordHash');
    invalidateUserAuthCache(String(req.params.id));

    res.json({ success: true, user, message: 'Staff profile updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete user (MAIN_ADMIN, BRANCH_ADMIN, or BRANCH_MANAGER for own branch staff)
router.delete('/:id', requireRole('MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER'), requirePageAccess('staff'), async (req: Request, res: Response) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    if (user.role === 'MAIN_ADMIN') {
      res.status(400).json({ success: false, message: 'Cannot delete Main Administrator' });
      return;
    }

    if (req.user?.role !== 'MAIN_ADMIN') {
      if (String(user.branchId) !== String(req.user?.branchId)) {
        res.status(403).json({ success: false, message: 'Forbidden: Cannot delete users outside your branch' });
        return;
      }
      if (user.role === 'BRANCH_ADMIN') {
        res.status(403).json({ success: false, message: 'Forbidden: Cannot delete Branch Administrator accounts' });
        return;
      }
    }

    await User.findByIdAndDelete(req.params.id);
    invalidateUserAuthCache(String(req.params.id));
    res.json({ success: true, message: `Staff member ${user.name} deleted successfully` });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
