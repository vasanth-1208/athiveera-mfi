import { AsyncLocalStorage } from 'async_hooks';
import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';

export interface TenantStore {
  isMadathukulam: boolean;
  branchId: string;
}

export const tenantContext = new AsyncLocalStorage<TenantStore>();

let madathukulamConnection: mongoose.Connection | null = null;
const knownSchemas = new Map<string, mongoose.Schema>();

export function registerTenantSchema(modelName: string, schema: mongoose.Schema) {
  knownSchemas.set(modelName, schema);
  if (madathukulamConnection && !madathukulamConnection.models[modelName]) {
    try {
      madathukulamConnection.model(modelName, schema);
    } catch {}
  }
}

export function syncAllSchemasToConnection(conn: mongoose.Connection | null) {
  if (!conn) return;
  // 1. Sync from knownSchemas
  for (const [name, schema] of knownSchemas.entries()) {
    if (!conn.models[name]) {
      try {
        conn.model(name, schema);
      } catch {}
    }
  }
  // 2. Sync from default mongoose.models (captures Branch, User, Settings, etc.)
  for (const [name, model] of Object.entries(mongoose.models)) {
    if (!conn.models[name]) {
      try {
        conn.model(name, model.schema);
      } catch {}
    }
  }
}

export function setMadathukulamConnection(conn: mongoose.Connection | null) {
  madathukulamConnection = conn;
  if (conn) {
    syncAllSchemasToConnection(conn);
  }
}

export function getMadathukulamConnection(): mongoose.Connection | null {
  return madathukulamConnection;
}

export function isMadathukulamBranch(branchIdOrCode: string): boolean {
  const branchParam = String(branchIdOrCode || '').trim();
  return (
    branchParam === '6ae04a4dcd3e67c80b98119e' ||
    branchParam.toUpperCase() === 'MD' ||
    branchParam.toUpperCase() === 'MDKM' ||
    branchParam.toLowerCase().includes('madathukulam')
  );
}

export function updateTenantContext(branchIdOrCode: string): void {
  const store = tenantContext.getStore();
  if (store) {
    store.branchId = branchIdOrCode;
    store.isMadathukulam = isMadathukulamBranch(branchIdOrCode);
  }
}

/**
 * Run an async callback within a specific tenant context.
 */
export async function withTenant<T>(branchIdOrCode: string, fn: () => Promise<T>): Promise<T> {
  const isMadathukulam = isMadathukulamBranch(branchIdOrCode);
  if (isMadathukulam && madathukulamConnection) {
    syncAllSchemasToConnection(madathukulamConnection);
  }
  return tenantContext.run({ isMadathukulam, branchId: branchIdOrCode }, fn);
}

/**
 * Express middleware that extracts active branch context from headers, query params, body, or user session.
 * Automatically scopes all model operations within the request lifecycle to the appropriate MongoDB cluster.
 */
export function tenantMiddleware(req: Request, res: Response, next: NextFunction) {
  const branchHeader = (req.headers['x-branch-id'] || req.headers['x-branch-code'] || '') as string;
  const branchQuery = (req.query.branchId || '') as string;
  const branchBody = (req.body?.branchId || '') as string;
  const userBranch = (req as any).user?.branchId ? String((req as any).user.branchId) : '';

  const branchParam = String(branchHeader || branchQuery || branchBody || userBranch || '').trim();
  const isMadathukulam = isMadathukulamBranch(branchParam);

  if (isMadathukulam && madathukulamConnection) {
    syncAllSchemasToConnection(madathukulamConnection);
  }

  tenantContext.run({ isMadathukulam, branchId: branchParam }, () => {
    next();
  });
}

/**
 * Creates a transparent tenant-aware Mongoose model.
 * In Madathukulam context, calls are routed to madathukulamConnection.
 * In Pollachi / default context, calls are routed to primary mongoose.connection.
 */
export function createTenantModel<M extends mongoose.Model<any>>(
  modelName: string,
  defaultModel: M
): M {
  registerTenantSchema(modelName, defaultModel.schema);
  return new Proxy(defaultModel, {
    get(target, prop, receiver) {
      const store = tenantContext.getStore();
      if (store?.isMadathukulam && madathukulamConnection) {
        let mdModel = madathukulamConnection.models[modelName];
        if (!mdModel) {
          try {
            mdModel = madathukulamConnection.model(modelName, defaultModel.schema);
          } catch {
            mdModel = madathukulamConnection.models[modelName] || (target as any);
          }
        }
        const value = Reflect.get(mdModel, prop, mdModel);
        if (typeof value === 'function') {
          return value.bind(mdModel);
        }
        return value;
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === 'function') {
        return value.bind(target);
      }
      return value;
    },
    construct(target, args) {
      const store = tenantContext.getStore();
      if (store?.isMadathukulam && madathukulamConnection) {
        let mdModel = madathukulamConnection.models[modelName];
        if (!mdModel) {
          try {
            mdModel = madathukulamConnection.model(modelName, defaultModel.schema);
          } catch {
            mdModel = madathukulamConnection.models[modelName] || (target as any);
          }
        }
        return new (mdModel as any)(...args);
      }
      return new (target as any)(...args);
    },
    apply(target, thisArg, args) {
      const store = tenantContext.getStore();
      if (store?.isMadathukulam && madathukulamConnection) {
        let mdModel = madathukulamConnection.models[modelName];
        if (!mdModel) {
          try {
            mdModel = madathukulamConnection.model(modelName, defaultModel.schema);
          } catch {
            mdModel = madathukulamConnection.models[modelName] || (target as any);
          }
        }
        return Reflect.apply(mdModel as any, thisArg, args);
      }
      return Reflect.apply(target as any, thisArg, args);
    }
  });
}
