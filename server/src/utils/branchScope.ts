import { Request } from 'express';
import { Branch } from '../models/Branch';
import { withTenant } from '../config/tenantContext';

export interface ScopedBranchInfo {
  _id: any;
  code?: string;
  name?: string;
  cashBalance?: number;
  bankBalance?: number;
}

/**
 * Resolves the optional target branchId from request query and caller role.
 * Returns `undefined` when MAIN_ADMIN or BRANCH_ADMIN selects All Branches ('', 'ALL').
 */
export function resolveScopedBranchId(req: Request, explicitBranchId?: any): string | undefined {
  if (req.user?.role !== 'MAIN_ADMIN' && req.user?.role !== 'BRANCH_ADMIN') {
    return req.user?.branchId ? String(req.user.branchId) : undefined;
  }
  const candidate = explicitBranchId !== undefined
    ? explicitBranchId
    : (req.headers['x-branch-id'] || req.headers['x-branch-code']);
  const raw = String(candidate ?? '').trim();
  if (!raw || raw === 'ALL' || raw === 'undefined' || raw === 'null') {
    return undefined;
  }
  return raw;
}

/**
 * Runs an operation either against a single scoped branch tenant or concurrently across
 * all active branches (in both dual-cluster and single-database modes without double-counting).
 */
export async function mapAcrossBranches<T>(
  targetBranchId: string | undefined,
  fn: (branch: ScopedBranchInfo) => Promise<T>
): Promise<T[]> {
  if (targetBranchId) {
    const branchDoc = await withTenant('PL', () =>
      Branch.findById(targetBranchId).select('_id code name cashBalance bankBalance').lean()
    ).catch(() => null);
    const branchInfo: ScopedBranchInfo = (branchDoc as any) || { _id: targetBranchId };
    return [await withTenant(String(targetBranchId), () => fn(branchInfo))];
  }

  const branches = await withTenant('PL', () =>
    Branch.find({ active: true }).select('_id code name cashBalance bankBalance').sort({ createdAt: 1 }).lean()
  );

  if (!branches || branches.length === 0) {
    return [await withTenant('PL', () => fn({ _id: undefined, code: 'PL', name: 'Primary Branch' }))];
  }

  return Promise.all(
    branches.map((b: any) => withTenant(String(b._id), () => fn(b)))
  );
}

/**
 * Resolves which cluster ('PL' or 'MD') holds a specific document by ID.
 */
export async function findTenantForId<T = any>(
  fetcher: () => Promise<T | null>
): Promise<{ tenant: 'PL' | 'MD'; doc: T } | null> {
  const plDoc = await withTenant('PL', fetcher);
  if (plDoc) return { tenant: 'PL', doc: plDoc };
  const mdDoc = await withTenant('MD', fetcher);
  if (mdDoc) return { tenant: 'MD', doc: mdDoc };
  return null;
}

/**
 * Ensures populated branch metadata is always present even across cluster boundaries.
 */
export function attachBranchRef<T extends Record<string, any>>(doc: T, branch: ScopedBranchInfo): T {
  if (!doc) return doc;
  const plain: any = typeof (doc as any).toObject === 'function' ? (doc as any).toObject() : { ...doc };
  if ((!plain.branchId || typeof plain.branchId !== 'object' || !plain.branchId.name) && branch._id) {
    plain.branchId = {
      _id: branch._id,
      name: branch.name || (plain.branchId?.name ?? ''),
      code: branch.code || (plain.branchId?.code ?? '')
    };
  }
  return plain;
}
