import { LeaseError } from '../utils/lock.js';

// In-memory store with the same interface as the Firestore store. Used by tests only
// (production always uses Firestore; state must never live only in memory).
export class MemoryStore {
  constructor() { this.cols = new Map(); this.locks = new Map(); this.seq = new Map(); }
  _c(col) { if (!this.cols.has(col)) this.cols.set(col, new Map()); return this.cols.get(col); }
  async get(col, id) { const v = this._c(col).get(String(id)); return v === undefined ? null : structuredClone(v); }

  _validateLocks(lockList) {
    const now = Date.now();
    for (const l of lockList) {
      if (!l.name) continue;
      if (l.ref?.released) {
        throw new LeaseError(`Lock ${l.name} has already been released`);
      }
      const cur = this.locks.get(l.name);
      if (!cur) {
        throw new LeaseError(`Lock ${l.name} lease expired or was lost during processing (not_found)`);
      }
      if (l.owner && cur.owner !== l.owner) {
        throw new LeaseError(`Lock ${l.name} lease expired or was lost during processing (owner_mismatch)`);
      }
      if (cur.expiresAt <= now) {
        throw new LeaseError(`Lock ${l.name} lease expired or was lost during processing (expired)`);
      }
      if (l.fencingToken != null && cur.fencingToken !== l.fencingToken) {
        throw new LeaseError(`Lock ${l.name} lease fencing token mismatch`);
      }
    }
  }

  async runGuarded(locks, mutationFn) {
    const flattenLocks = (item) => {
      if (!item) return [];
      if (Array.isArray(item)) return item.flatMap(flattenLocks);
      if (item.leases && Array.isArray(item.leases)) return item.leases.flatMap(flattenLocks);
      return [item];
    };
    const raw = flattenLocks(locks);
    const lockList = raw.map((l) => ({
      name: l.name || l,
      owner: l.owner,
      fencingToken: l.fencingToken,
      ref: typeof l === 'object' ? l : null,
    }));

    this._validateLocks(lockList);

    const staged = new Map();
    const getColStaged = (col) => {
      let m = staged.get(col);
      if (!m) {
        m = new Map();
        staged.set(col, m);
      }
      return m;
    };

    const txStore = {
      get: async (col, id) => {
        const safeId = String(id);
        const colMap = staged.get(col);
        if (colMap && colMap.has(safeId)) {
          const op = colMap.get(safeId);
          if (op.type === 'delete') return null;
          return structuredClone(op.data);
        }
        const v = this._c(col).get(safeId);
        return v === undefined ? null : structuredClone(v);
      },
      set: (col, id, data) => {
        const safeId = String(id);
        getColStaged(col).set(safeId, {
          type: 'set',
          data: structuredClone(data),
        });
      },
      merge: (col, id, patch) => {
        const safeId = String(id);
        const colMap = getColStaged(col);
        let cur = {};
        if (colMap.has(safeId)) {
          const op = colMap.get(safeId);
          if (op.type === 'set') {
            cur = op.data;
          }
        } else {
          const v = this._c(col).get(safeId);
          if (v !== undefined) {
            cur = v;
          }
        }
        colMap.set(safeId, {
          type: 'set',
          data: { ...structuredClone(cur), ...structuredClone(patch) },
        });
      },
      delete: (col, id) => {
        const safeId = String(id);
        getColStaged(col).set(safeId, {
          type: 'delete',
        });
      },
      list: async (col, { limit } = {}) => {
        const merged = new Map();
        for (const [id, v] of this._c(col).entries()) {
          merged.set(id, structuredClone(v));
        }
        const colMap = staged.get(col);
        if (colMap) {
          for (const [id, op] of colMap.entries()) {
            if (op.type === 'delete') {
              merged.delete(id);
            } else {
              merged.set(id, structuredClone(op.data));
            }
          }
        }
        const out = [...merged.entries()].map(([id, v]) => ({ id, ...structuredClone(v) }));
        return limit ? out.slice(0, limit) : out;
      },
      where: async (col, field, value, { limit } = {}) => {
        const all = await txStore.list(col);
        const out = all.filter((d) => d[field] === value);
        return limit ? out.slice(0, limit) : out;
      },
    };

    const result = await mutationFn(txStore);

    this._validateLocks(lockList);

    for (const [col, colMap] of staged.entries()) {
      const c = this._c(col);
      for (const [id, op] of colMap.entries()) {
        if (op.type === 'delete') {
          c.delete(id);
        } else {
          c.set(id, structuredClone(op.data));
        }
      }
    }

    return result;
  }

  async set(col, id, data, opts = {}) {
    if (opts.lock) {
      return this.runGuarded(opts.lock, (tx) => tx.set(col, id, data));
    }
    this._c(col).set(String(id), structuredClone(data));
  }

  async merge(col, id, patch, opts = {}) {
    if (opts.lock) {
      return this.runGuarded(opts.lock, (tx) => tx.merge(col, id, patch));
    }
    const cur = this._c(col).get(String(id)) || {};
    this._c(col).set(String(id), { ...cur, ...structuredClone(patch) });
  }

  async delete(col, id) { this._c(col).delete(String(id)); }
  async list(col, { limit } = {}) {
    const out = [...this._c(col).entries()].map(([id, v]) => ({ id, ...structuredClone(v) }));
    return limit ? out.slice(0, limit) : out;
  }
  async where(col, field, value, { limit } = {}) {
    const all = await this.list(col);
    const out = all.filter((d) => d[field] === value);
    return limit ? out.slice(0, limit) : out;
  }
  async nextSeq(name) { const n = (this.seq.get(name) || 0) + 1; this.seq.set(name, n); return n; }
  async tryLock(name, owner, ttlMs, opts = {}) {
    const now = Date.now(); const cur = this.locks.get(name);
    if (cur) {
      if (cur.expiresAt > now) {
        if (cur.owner === owner && opts.renew === true) {
          if (opts.expectedToken != null && cur.fencingToken !== opts.expectedToken) return false;
          this.locks.set(name, { owner, expiresAt: now + ttlMs, fencingToken: cur.fencingToken, updatedAt: now });
          return true;
        }
        return false;
      }
      const newToken = (cur.fencingToken || 0) + 1;
      this.locks.set(name, { owner, expiresAt: now + ttlMs, fencingToken: newToken, updatedAt: now });
      return true;
    }
    this.locks.set(name, { owner, expiresAt: now + ttlMs, fencingToken: 1, updatedAt: now });
    return true;
  }
  async renewLock(name, owner, ttlMs, expectedToken = null) {
    return this.tryLock(name, owner, ttlMs, { renew: true, expectedToken });
  }
  async unlock(name, owner, expectedToken = null) {
    const cur = this.locks.get(name);
    if (cur && cur.owner === owner) {
      if (expectedToken != null && cur.fencingToken !== expectedToken) return;
      this.locks.delete(name);
    }
  }
  async checkLock(name, owner, expectedToken = null) {
    const now = Date.now();
    const cur = this.locks.get(name);
    if (!cur) return { valid: false, reason: 'not_found' };
    if (cur.owner !== owner) return { valid: false, reason: 'owner_mismatch', currentOwner: cur.owner };
    if (cur.expiresAt <= now) return { valid: false, reason: 'expired', expiresAt: cur.expiresAt };
    if (expectedToken != null && cur.fencingToken !== expectedToken) return { valid: false, reason: 'token_mismatch', fencingToken: cur.fencingToken, expectedToken };
    return { valid: true, owner: cur.owner, expiresAt: cur.expiresAt, fencingToken: cur.fencingToken };
  }
}
