import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { ENV } from '../config/env';
import { User, UserRole } from '../models/User';
import { updateTenantContext, withTenant } from '../config/tenantContext';

export interface AuthUser {
  id: string;
  _id?: string;
  username: string;
  name: string;
  role: UserRole;
  branchId: string | null;
  allowedPages?: string[];
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

interface CachedUserAuth {
  active: boolean;
  role: UserRole;
  branchId: string | null;
  allowedPages: string[];
  expiresAt: number;
}

const USER_AUTH_CACHE = new Map<string, CachedUserAuth>();
const AUTH_CACHE_TTL_MS = 30 * 1000;

export function invalidateUserAuthCache(userId?: string): void {
  if (userId) {
    USER_AUTH_CACHE.delete(String(userId));
  } else {
    USER_AUTH_CACHE.clear();
  }
}

export async function authenticate(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  let token: string | undefined;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  } else if (req.query && typeof req.query.token === 'string') {
    token = req.query.token;
  }

  if (!token) {
    res.status(401).json({ success: false, message: 'Authentication token required' });
    return;
  }

  try {
    const decoded = jwt.verify(token, ENV.JWT_SECRET) as AuthUser;
    const userId = String(decoded.id || decoded._id || '');

    let cached = USER_AUTH_CACHE.get(userId);
    const now = Date.now();
    if (!cached || cached.expiresAt <= now) {
      const dbUser = await withTenant('PL', () =>
        User.findById(userId).select('active role branchId allowedPages').lean()
      );
      if (dbUser) {
        cached = {
          active: dbUser.active !== false,
          role: dbUser.role,
          branchId: dbUser.branchId ? String(dbUser.branchId) : null,
          allowedPages: Array.isArray(dbUser.allowedPages) ? dbUser.allowedPages : [],
          expiresAt: now + AUTH_CACHE_TTL_MS
        };
        USER_AUTH_CACHE.set(userId, cached);
      }
    }

    if (cached) {
      if (!cached.active) {
        res.status(401).json({ success: false, message: 'Account has been deactivated' });
        return;
      }
      decoded.role = cached.role;
      decoded.branchId = cached.branchId;
      decoded.allowedPages = cached.allowedPages;
    }

    req.user = decoded;

    // Bind tenant context securely after authenticating token
    if (decoded.branchId) {
      if (decoded.role === 'COLLECTION_STAFF' || decoded.role === 'BRANCH_MANAGER') {
        // Collection staff and Branch Manager can never switch tenant via headers or query params
        updateTenantContext(decoded.branchId);
      } else if (decoded.role !== 'MAIN_ADMIN') {
        const hasExplicitReadBranch =
          req.method === 'GET' &&
          (Boolean(req.headers['x-branch-id']) ||
            (req.query?.branchId && req.query.branchId !== 'ALL' && req.query.branchId !== 'undefined' && req.query.branchId !== 'null'));
        if (!hasExplicitReadBranch || req.method !== 'GET') {
          updateTenantContext(decoded.branchId);
        }
      }
    }

    next();
  } catch (error) {
    res.status(401).json({ success: false, message: 'Invalid or expired authentication token' });
  }
}
