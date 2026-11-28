import { DEFAULT_SETTINGS } from '../config/constants.js';
import { newId, slugify } from '../utils/misc.js';
import { acquireOrderedLocks, sortLockKeys } from '../utils/lock.js';

export class OwnershipChangedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OwnershipChangedError';
    this.isOwnershipChangedError = true;
  }
}

// Typed accessors over the durable store. No names or IDs are hardcoded here:
// PMs, team roles and mappings come from Admin Panel configuration.
export class State {
  constructor(store) {
    this.store = store;
    this._teamLocks = new Map();
  }

  async settings() {
    const s = (await this.store.get('config', 'settings')) || {};
    return { ...structuredClone(DEFAULT_SETTINGS), ...s };
  }
  async saveSettings(patch) { await this.store.merge('config', 'settings', patch); return this.settings(); }

  // ---- PMs ----
  async pms() { return (await this.store.list('pms')).filter((p) => p.status !== 'removed' && p.status !== 'deleting'); }
  async getPm(id) { return this.store.get('pms', id); }
  async pmByUser(userId) { return (await this.pms()).find((p) => p.discordUserId === userId) || null; }
  async createPm({ id, name, discordUserId }, opts = {}) {
    const pms = await this.pms();
    const slug = slugify(name);
    if (pms.some((p) => p.slug === slug)) throw new Error(`A PM named "${name}" already exists.`);
    if (pms.some((p) => p.discordUserId === discordUserId)) throw new Error('That user is already a PM.');
    const teams = await this.teams();
    const allTeamIds = teams.map((t) => t.id);
    const pm = { id: id || newId(), name: name.trim(), slug, discordUserId, teamIds: allTeamIds, repo: null, status: 'active', createdAt: Date.now() };
    await this.store.set('pms', pm.id, pm, opts); return pm;
  }
  async updatePm(id, patch, opts = {}) { await this.store.merge('pms', id, patch, opts); return this.getPm(id); }
  async assignTeamToAllPms(teamId) {
    const pms = await this.pms();
    const updated = [];
    for (const pm of pms) {
      const cur = pm.teamIds || [];
      if (!cur.includes(teamId)) {
        const next = [...cur, teamId];
        await this.store.merge('pms', pm.id, { teamIds: next });
        updated.push({ ...pm, teamIds: next });
      } else {
        updated.push(pm);
      }
    }
    return updated;
  }
  async ensureGlobalTeamRoleAssignments(validTeamIds = null) {
    const [pms, teams] = await Promise.all([this.pms(), this.teams()]);
    const allTeamIds = Array.isArray(validTeamIds) ? validTeamIds : teams.map((t) => t.id);
    const updated = [];
    for (const pm of pms) {
      if (pm.name?.toLowerCase().includes('other pm')) {
        updated.push(pm);
        continue;
      }
      const cur = pm.teamIds || [];
      const missing = allTeamIds.filter((tid) => !cur.includes(tid));
      const obsolete = cur.filter((tid) => !allTeamIds.includes(tid));
      if (missing.length > 0 || obsolete.length > 0) {
        const next = Array.from(new Set([...cur.filter((tid) => allTeamIds.includes(tid)), ...allTeamIds]));
        await this.store.merge('pms', pm.id, { teamIds: next });
        updated.push({ ...pm, teamIds: next });
      } else {
        updated.push(pm);
      }
    }
    return updated;
  }

  // ---- team roles ----
  async teams() { return (await this.store.list('teams')).filter((t) => t.status !== 'removed' && t.status !== 'deleting'); }
  async getTeam(id) { return this.store.get('teams', id); }
  async teamByRole(roleId) {
    if (!roleId) return null;
    return (await this.teams()).find((t) => t.roleId === roleId) || null;
  }
  async teamBySlug(slug) {
    if (!slug) return null;
    return (await this.teams()).find((t) => t.slug === slug) || null;
  }
  async teamByName(name) {
    if (!name) return null;
    const n = name.trim().toLowerCase();
    const s = slugify(name);
    return (await this.teams()).find((t) => t.name.toLowerCase() === n || t.slug === s) || null;
  }
  async createTeam({ name, roleId = null, slug = null }) {
    const finalSlug = slug || slugify(name);
    const lockKey = roleId ? `role:${roleId}` : `slug:${finalSlug}`;
    if (this._teamLocks.has(lockKey)) {
      return this._teamLocks.get(lockKey);
    }
    const p = (async () => {
      const teams = await this.teams();
      const existing = teams.find((t) => t.slug === finalSlug || (roleId && t.roleId === roleId));
      if (existing) {
        if (roleId && !existing.roleId) {
          await this.store.merge('teams', existing.id, { roleId });
          return this.getTeam(existing.id);
        }
        if (roleId && existing.roleId === roleId) {
          return existing;
        }
        throw new Error(`A team role named "${name}" already exists.`);
      }
      const t = { id: newId(), name: name.trim(), slug: finalSlug, roleId: roleId || null, status: 'active', createdAt: Date.now() };
      await this.store.set('teams', t.id, t);
      await this.assignTeamToAllPms(t.id);
      return t;
    })().finally(() => {
      this._teamLocks.delete(lockKey);
    });
    this._teamLocks.set(lockKey, p);
    return p;
  }
  async updateTeam(id, patch, opts = {}) { await this.store.merge('teams', id, patch, opts); return this.getTeam(id); }

  // ---- members ----
  async members() { return this.store.list('members'); }
  async getMember(userId) { return this.store.get('members', userId); }
  async saveMember(userId, patch, opts = {}) { await this.store.merge('members', userId, patch, opts); return this.getMember(userId); }
  async membersOfPm(pmId) { return (await this.members()).filter((m) => m.pmId === pmId && m.status === 'approved'); }

  // ---- GitHub identity map ----
  async githubOwner(username) {
    if (!username) return null;
    return this.store.get('githubLinks', String(username).toLowerCase().trim());
  }

  async planGithubLocks(userId, username, { override = false } = {}) {
    if (!userId || !username) {
      throw new Error('User ID and GitHub username are required.');
    }
    const rawUsername = String(username).trim();
    const targetKey = rawUsername.toLowerCase();
    const m = await this.getMember(userId);
    const oldKey = m?.github?.username
      ? String(m.github.username).toLowerCase().trim()
      : null;
    const cur = await this.githubOwner(targetKey);
    const previousOwnerId = (cur && cur.userId !== userId) ? cur.userId : null;

    const lockKeys = [`member:${userId}`, `github:${targetKey}`];
    if (oldKey && oldKey !== targetKey) {
      lockKeys.push(`github:${oldKey}`);
    }
    if (override && previousOwnerId) {
      lockKeys.push(`member:${previousOwnerId}`);
    }

    return {
      targetKey,
      oldKey,
      previousOwnerId,
      lockKeys: sortLockKeys(lockKeys),
    };
  }

  async applyGithubLink(tx, arg1, arg2, arg3) {
    let userId;
    let username;
    let override = false;
    let expectedOldKey;
    let expectedPrevOwnerId;

    if (typeof arg1 === 'object' && arg1 !== null) {
      userId = arg1.userId;
      username = arg1.username;
      override = Boolean(arg1.override);
      expectedOldKey = arg1.expectedOldKey;
      expectedPrevOwnerId = arg1.expectedPrevOwnerId;
    } else {
      userId = arg1;
      username = arg2;
      const opts = arg3 || {};
      override = Boolean(opts.override);
      expectedOldKey = opts.expectedOldKey;
      expectedPrevOwnerId = opts.expectedPrevOwnerId;
    }

    if (!userId || !username) {
      throw new Error('User ID and GitHub username are required.');
    }

    const rawUsername = String(username).trim();
    const targetKey = rawUsername.toLowerCase();

    // 1. ALL READS FIRST (Strict Firestore transaction compliance)
    const targetLink = await tx.get('githubLinks', targetKey);
    const targetMember = await tx.get('members', userId);
    const actualOldKey = targetMember?.github?.username
      ? String(targetMember.github.username).toLowerCase().trim()
      : null;
    const oldLink = (actualOldKey && actualOldKey !== targetKey)
      ? await tx.get('githubLinks', actualOldKey)
      : null;
    const actualPrevOwnerId = (targetLink && targetLink.userId !== userId)
      ? targetLink.userId
      : null;
    const prevOwnerMember = (actualPrevOwnerId && override)
      ? await tx.get('members', actualPrevOwnerId)
      : null;

    // 2. VALIDATIONS
    if (expectedOldKey !== undefined && actualOldKey !== expectedOldKey) {
      throw new OwnershipChangedError(
        `GitHub ownership changed during acquisition: expected old handle "${expectedOldKey}", found "${actualOldKey}"`
      );
    }
    if (expectedPrevOwnerId !== undefined && actualPrevOwnerId !== expectedPrevOwnerId) {
      throw new OwnershipChangedError(
        `GitHub ownership changed during acquisition: expected previous owner "${expectedPrevOwnerId}", found "${actualPrevOwnerId}"`
      );
    }

    if (targetLink && targetLink.userId !== userId && !override) {
      throw new Error('That GitHub account is already linked to another member.');
    }

    if (oldLink && oldLink.userId !== userId) {
      throw new Error(
        `Cannot link GitHub handle "${rawUsername}": member's previous handle "${actualOldKey}" belongs to user "${oldLink.userId}". Database discrepancy detected; aborting.`
      );
    }

    // 3. ALL WRITES AFTER READS
    const now = Date.now();

    if (actualPrevOwnerId && override) {
      const prevHandle = prevOwnerMember?.github?.username
        ? String(prevOwnerMember.github.username).toLowerCase().trim()
        : null;
      if (prevHandle === targetKey) {
        tx.merge('members', actualPrevOwnerId, { github: null });
      }
    }

    if (actualOldKey && actualOldKey !== targetKey) {
      tx.delete('githubLinks', actualOldKey);
    }

    tx.set('githubLinks', targetKey, { userId, username: rawUsername, linkedAt: now });
    tx.merge('members', userId, { github: { username: rawUsername, linkedAt: now } });

    return {
      userId,
      username: rawUsername,
      targetKey,
      previousOwnerId: actualPrevOwnerId,
    };
  }

  async linkGithub(userId, username, { override = false, lock = null } = {}) {
    if (lock) {
      const plan = await this.planGithubLocks(userId, username, { override });

      const flattenLocks = (item) => {
        if (!item) return [];
        if (Array.isArray(item)) return item.flatMap(flattenLocks);
        if (item.leases && Array.isArray(item.leases)) return item.leases.flatMap(flattenLocks);
        return [item];
      };
      const raw = flattenLocks(lock);
      const heldLockNames = new Set(raw.map((l) => (typeof l === 'object' ? l?.name : l)).filter(Boolean));

      for (const reqKey of plan.lockKeys) {
        if (!heldLockNames.has(reqKey)) {
          throw new Error(
            `Supplied lock set is missing required lock: "${reqKey}". Held locks: [${[...heldLockNames].join(', ')}]`
          );
        }
      }

      return this.store.runGuarded(lock, (tx) =>
        this.applyGithubLink(tx, {
          userId,
          username,
          override,
          expectedOldKey: plan.oldKey,
          expectedPrevOwnerId: plan.previousOwnerId,
        })
      );
    }

    const MAX_RETRIES = 3;
    let lastError = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      const plan = await this.planGithubLocks(userId, username, { override });
      const lockOwner = `github:${userId}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
      const leaseSet = await acquireOrderedLocks(this.store, lockOwner, plan.lockKeys, {
        ttlMs: 15_000,
        renewIntervalMs: 5_000,
      });

      if (!leaseSet) {
        if (attempt < MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, 50 * attempt));
          continue;
        }
        throw new Error('Failed to acquire locks for GitHub linking; operation timed out.');
      }

      try {
        return await this.store.runGuarded(leaseSet, (tx) =>
          this.applyGithubLink(tx, {
            userId,
            username,
            override,
            expectedOldKey: plan.oldKey,
            expectedPrevOwnerId: plan.previousOwnerId,
          })
        );
      } catch (err) {
        lastError = err;
        if (err?.isOwnershipChangedError && attempt < MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, 25 * attempt));
          continue;
        }
        throw err;
      } finally {
        await leaseSet.release();
      }
    }

    throw lastError || new Error('Failed to link GitHub account after maximum retries.');
  }
}
