import { Request, Response, NextFunction } from 'express';
import { UserRole } from '../models/User';

export function extractBranchIdString(branchRef: any): string {
  if (!branchRef) return '';
  if (typeof branchRef === 'object' && ('_id' in branchRef || 'id' in branchRef)) {
    return String(branchRef._id || branchRef.id || '').trim();
  }
  return String(branchRef).trim();
}

export function assertOwnBranch(req: Request, res: Response, docBranchRef: any): boolean {
  if (!req.user) {
    res.status(401).json({ success: false, message: 'Unauthenticated' });
    return false;
  }
  if (req.user.role === 'MAIN_ADMIN') return true;

  const userBranch = extractBranchIdString(req.user.branchId);
  const docBranch = extractBranchIdString(docBranchRef);
  if (!userBranch || !docBranch || docBranch !== userBranch) {
    res.status(403).json({
      success: false,
      message: 'Forbidden: You cannot modify records outside your assigned branch'
    });
    return false;
  }
  return true;
}

export function requireRole(...permittedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Unauthenticated' });
      return;
    }

    // MAIN_ADMIN has unrestricted global access
    if (req.user.role === 'MAIN_ADMIN') {
      next();
      return;
    }

    // BRANCH_ADMIN and BRANCH_MANAGER can never access global /branches routes
    if (req.user.role === 'BRANCH_ADMIN' || req.user.role === 'BRANCH_MANAGER') {
      const pathToCheck = (req.baseUrl + req.path).toLowerCase();
      if (pathToCheck.includes('/branches') || pathToCheck.includes('/api/branches')) {
        res.status(403).json({
          success: false,
          message: 'Forbidden: Branch Admin / Manager cannot access or modify global branch configurations'
        });
        return;
      }
    }

    if (!permittedRoles.includes(req.user.role)) {
      res.status(403).json({
        success: false,
        message: `Forbidden: Action requires one of [${permittedRoles.join(', ')}] roles`
      });
      return;
    }

    next();
  };
}

export function requirePageAccess(pageKey: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Unauthenticated' });
      return;
    }
    if (req.user.role === 'MAIN_ADMIN') {
      next();
      return;
    }
    if ((req.user.role === 'BRANCH_ADMIN' || req.user.role === 'BRANCH_MANAGER') && (pageKey === 'branches' || pageKey === 'import')) {
      res.status(403).json({ success: false, message: `Forbidden: Branch Admin / Manager cannot access '${pageKey}'` });
      return;
    }
    const allowed = req.user.allowedPages;
    if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes(pageKey)) {
      res.status(403).json({
        success: false,
        message: `Forbidden: Your account does not have access to '${pageKey}'`
      });
      return;
    }
    next();
  };
}

export function enforceBranchScope(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ success: false, message: 'Unauthenticated' });
    return;
  }

  // MAIN_ADMIN has unrestricted branch access across all branches
  if (req.user.role === 'MAIN_ADMIN') {
    next();
    return;
  }

  // BRANCH_ADMIN can READ (GET) any branch, but can only MODIFY (POST, PUT, DELETE, PATCH) their own branch;
  // BRANCH_MANAGER and COLLECTION_STAFF are locked strictly to their assigned branch for both READ and MODIFY
  if (req.user.role === 'BRANCH_ADMIN') {
    if (req.method === 'GET') {
      next();
      return;
    }

    if (!req.user.branchId) {
      res.status(403).json({ success: false, message: 'User is not assigned to any branch' });
      return;
    }

    // For mutations (POST, PUT, DELETE, PATCH), verify target branch matches user.branchId
    let requestedBranchId = req.params.branchId || req.query.branchId || req.body?.branchId || req.headers['x-branch-id'];
    if (requestedBranchId && typeof requestedBranchId === 'object' && ('_id' in requestedBranchId || 'id' in requestedBranchId)) {
      requestedBranchId = requestedBranchId._id || requestedBranchId.id;
    }
    const reqStr = String(requestedBranchId || '').trim();
    const isInvalid = !reqStr || reqStr === '[object Object]' || reqStr === 'undefined' || reqStr === 'null' || reqStr === 'ALL';

    if (!isInvalid && reqStr !== String(req.user.branchId)) {
      res.status(403).json({ 
        success: false, 
        message: 'Forbidden: You have read-only access to other branches and cannot modify records outside your assigned branch' 
      });
      return;
    }

    // Force branchId to user's assigned branch for safety
    if (req.body && typeof req.body === 'object') {
      req.body.branchId = req.user.branchId;
    }
    next();
    return;
  }

  // Non-admin users must have an assigned branch
  if (!req.user.branchId) {
    res.status(403).json({ success: false, message: 'User is not assigned to any branch' });
    return;
  }

  // Check requested branchId in params, query, body, or X-Branch-Id header
  let requestedBranchId = req.params.branchId || req.query.branchId || req.body?.branchId || req.headers['x-branch-id'];
  if (requestedBranchId && typeof requestedBranchId === 'object' && ('_id' in requestedBranchId || 'id' in requestedBranchId)) {
    requestedBranchId = requestedBranchId._id || requestedBranchId.id;
  }
  const reqStr = String(requestedBranchId || '').trim();
  const isInvalid = !reqStr || reqStr === '[object Object]' || reqStr === 'undefined' || reqStr === 'null' || reqStr === 'ALL';

  if (!isInvalid && reqStr !== String(req.user.branchId)) {
    res.status(403).json({ 
      success: false, 
      message: 'Forbidden: You do not have permission to access another branch' 
    });
    return;
  }

  // Force branchId to user's assigned branch for security
  if (req.body && typeof req.body === 'object') {
    req.body.branchId = req.user.branchId;
  }
  if (req.query) {
    req.query.branchId = req.user.branchId;
  }

  next();
}
