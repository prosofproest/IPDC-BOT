import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/storage/memory.js';
import { State, OwnershipChangedError } from '../src/core/state.js';
import { getLockPriority, sortLockKeys, acquireOrderedLocks } from '../src/utils/lock.js';
import { makeEnv } from './helpers/env.js';
import { Auth } from '../src/core/auth.js';
import { RetryQueue } from '../src/core/queue.js';
import { Router } from '../src/core/router.js';
import { KEYS } from '../src/core/structure.js';
import { register as registerRequests } from '../src/features/requests.js';

const GRID = '1568690888413282396';
const ADMIN = '1568690393824891141';

async function setupRequestsEnv() {
  const env = makeEnv();
  const { state, store, reconciler } = env;
  const t1 = await state.createTeam({ name: 'Frontend' });
  const t2 = await state.createTeam({ name: 'Backend' });
  const pmA = await state.createPm({ name: 'Asha Rao', discordUserId: 'pmA' });
  const pmB = await state.createPm({ name: 'Ravi K', discordUserId: 'pmB' });
  await state.updatePm(pmA.id, { teamIds: [t1.id, t2.id] });
  await state.updatePm(pmB.id, { teamIds: [t1.id] });
  await reconciler.run('seed');
  reconciler._ipdcId = (await store.get('registry', KEYS.roleIpdc)).id;

  const sent = [];
  const edits = [];
  const dms = [];
  const channelFor = async (key) => ({
    id: `ch-${key}`,
    send: async (p) => {
      sent.push({ key, p });
      return { id: `msg${sent.length}` };
    },
  });

  const applied = [];
  const roles = {
    idFor: (k) => reconciler.getObjectId(k),
    memberRoleKeys: async ({ pmId, teamId }) => ({
      ipdc: await reconciler.getObjectId(KEYS.roleIpdc),
      ...(pmId && { pm: await reconciler.getObjectId(KEYS.pmRole(pmId)) }),
      ...(teamId && { team: await reconciler.getObjectId(KEYS.teamRole(teamId)) }),
    }),
    apply: async (u, d) => {
      applied.push({ u, ...d });
    },
  };

  const client = {
    channels: {
      fetch: async () => ({
        messages: { fetch: async () => ({ edit: async (p) => edits.push(p) }) },
        permissionOverwrites: { delete: async () => {} },
      }),
    },
    users: {
      fetch: async (id) => ({ send: async (p) => dms.push({ id, p }) }),
    },
  };

  const queue = new RetryQueue(store);
  const auth = new Auth({
    ids: { grid: GRID, admin: ADMIN, get ipdc() { return reconciler._ipdcId; } },
    getSettings: () => state.settings(),
  });
  const github = { enabled: true };
  const ctx = {
    ...env,
    auth,
    queue,
    roles,
    client,
    messages: { channelFor },
    github,
    cfg: { ...env.cfg, discord: { guildId: 'g' } },
  };
  const router = new Router();
  registerRequests(router, ctx);
  const handler = (kind, id) => router._find(router.maps[kind], id);
  const inter = (userId, roleIds, customId, extra = {}) => {
    const log = [];
    return {
      log,
      user: { id: userId, tag: `${userId}#0` },
      member: { roleIds },
      customId,
      replied: false,
      deferred: false,
      deferReply: async function () { this.deferred = true; },
      editReply: async function (p) { log.push(p); },
      reply: async function (p) { log.push(p); this.replied = true; },
      followUp: async (p) => log.push(p),
      showModal: async (m) => log.push({ modal: m }),
      ...extra,
    };
  };

  return { ...env, queue, ctx, router, sent, edits, dms, applied, handler, inter, t1, t2, pmA, pmB };
}

const runReq = async (s, kind, i) => {
  const f = s.handler(kind, i.customId);
  await f.fn(i, f.args, s.ctx);
  return i;
};

test('lock: canonical priorities enforce strict ordering (reconcile < pm < team < member < github < role-ensure < unknown)', () => {
  assert.equal(getLockPriority('reconcile'), 1);
  assert.equal(getLockPriority('pm:core'), 2);
  assert.equal(getLockPriority('team:infra'), 3);
  assert.equal(getLockPriority('member:u100'), 4);
  assert.equal(getLockPriority('github:octocat'), 5);
  assert.equal(getLockPriority('role-ensure:r456'), 6);
  assert.equal(getLockPriority('unknown:custom'), 7);
  assert.equal(getLockPriority('arbitrary'), 7);

  const unordered = [
    'unknown:foo',
    'role-ensure:99',
    'github:octo',
    'member:u2',
    'member:u1',
    'team:t2',
    'team:t1',
    'pm:p2',
    'pm:p1',
    'reconcile',
    'github:alpha',
  ];

  const sorted = sortLockKeys(unordered);
  assert.deepEqual(sorted, [
    'reconcile',
    'pm:p1',
    'pm:p2',
    'team:t1',
    'team:t2',
    'member:u1',
    'member:u2',
    'github:alpha',
    'github:octo',
    'role-ensure:99',
    'unknown:foo',
  ]);
});

test('state.planGithubLocks(): plans complete sorted lock sets for all scenarios', async () => {
  const store = new MemoryStore();
  const state = new State(store);

  // 1. Initial link for new user
  const plan1 = await state.planGithubLocks('u1', 'Octocat');
  assert.equal(plan1.targetKey, 'octocat');
  assert.equal(plan1.oldKey, null);
  assert.equal(plan1.previousOwnerId, null);
  assert.deepEqual(plan1.lockKeys, ['member:u1', 'github:octocat']);

  // Set up u1 with octocat
  await state.linkGithub('u1', 'Octocat');

  // 2. User changing handle from octocat to newcat
  const plan2 = await state.planGithubLocks('u1', 'Newcat');
  assert.equal(plan2.targetKey, 'newcat');
  assert.equal(plan2.oldKey, 'octocat');
  assert.equal(plan2.previousOwnerId, null);
  // Both github locks and member lock, canonical order
  assert.deepEqual(plan2.lockKeys, ['member:u1', 'github:newcat', 'github:octocat']);

  // 3. Another user claiming already-linked handle without override
  const plan3 = await state.planGithubLocks('u2', 'Octocat', { override: false });
  assert.equal(plan3.targetKey, 'octocat');
  assert.equal(plan3.previousOwnerId, 'u1');
  assert.deepEqual(plan3.lockKeys, ['member:u2', 'github:octocat']);

  // 4. Admin override of u1's handle by u2
  const plan4 = await state.planGithubLocks('u2', 'Octocat', { override: true });
  assert.equal(plan4.targetKey, 'octocat');
  assert.equal(plan4.previousOwnerId, 'u1');
  assert.deepEqual(plan4.lockKeys, ['member:u1', 'member:u2', 'github:octocat']);
});

test('state: changing a user handle cleans old mapping and sets new mapping atomically', async () => {
  const store = new MemoryStore();
  const state = new State(store);

  await state.saveMember('u1', { id: 'u1', name: 'Alice' });
  await state.linkGithub('u1', 'OldHandle');

  assert.equal((await state.githubOwner('oldhandle')).userId, 'u1');
  assert.equal((await state.getMember('u1')).github.username, 'OldHandle');

  await state.linkGithub('u1', 'NewHandle');

  assert.equal(await state.githubOwner('oldhandle'), null, 'old handle mapping was deleted');
  assert.equal((await state.githubOwner('newhandle')).userId, 'u1', 'new handle mapping was created');
  assert.equal((await state.getMember('u1')).github.username, 'NewHandle', 'member record was updated');
});

test('state: stale old mapping aborts transaction on discrepancy without corrupting data', async () => {
  const store = new MemoryStore();
  const state = new State(store);

  // u1's member doc says it owns 'hackedhandle', but githubLinks says 'hackedhandle' belongs to u2
  await store.set('members', 'u1', { id: 'u1', github: { username: 'hackedhandle' } });
  await store.set('githubLinks', 'hackedhandle', { userId: 'u2', username: 'hackedhandle' });

  // u1 tries to link 'goodhandle'
  await assert.rejects(
    state.linkGithub('u1', 'goodhandle'),
    /Database discrepancy detected; aborting/
  );

  // Verify no writes occurred
  assert.equal(await state.githubOwner('goodhandle'), null, 'new handle was NOT created');
  assert.equal((await state.githubOwner('hackedhandle')).userId, 'u2', 'other user mapping NOT deleted');
  assert.equal((await state.getMember('u1')).github.username, 'hackedhandle', 'member doc untouched');
});

test('state: concurrent claims of the same handle are mutually exclusive', async () => {
  const store = new MemoryStore();
  const state = new State(store);

  await state.saveMember('u1', { id: 'u1' });
  await state.saveMember('u2', { id: 'u2' });

  // Fire both simultaneously
  const results = await Promise.allSettled([
    state.linkGithub('u1', 'contested_handle'),
    state.linkGithub('u2', 'contested_handle'),
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');

  assert.equal(fulfilled.length, 1, 'Exactly one concurrent claim must succeed');
  assert.equal(rejected.length, 1, 'The competing claim must fail');
  assert.match(rejected[0].reason.message, /already linked|Failed to acquire locks/);

  const owner = await state.githubOwner('contested_handle');
  assert.ok(owner.userId === 'u1' || owner.userId === 'u2');

  const winner = owner.userId;
  const loser = winner === 'u1' ? 'u2' : 'u1';
  assert.equal((await state.getMember(winner)).github?.username, 'contested_handle');
  assert.equal((await state.getMember(loser)).github, undefined);
});

test('state: admin override clears previous owner atomically', async () => {
  const store = new MemoryStore();
  const state = new State(store);

  await state.saveMember('u1', { id: 'u1', name: 'Original Owner' });
  await state.saveMember('u2', { id: 'u2', name: 'New Owner' });

  await state.linkGithub('u1', 'SharedHandle');
  assert.equal((await state.githubOwner('sharedhandle')).userId, 'u1');
  assert.equal((await state.getMember('u1')).github.username, 'SharedHandle');

  // Override by u2
  await state.linkGithub('u2', 'SharedHandle', { override: true });

  assert.equal((await state.githubOwner('sharedhandle')).userId, 'u2');
  assert.equal((await state.getMember('u2')).github.username, 'SharedHandle');
  assert.equal((await state.getMember('u1')).github, null, 'previous owner github cleared');
});

test('state: previous owner having a different handle is preserved on override', async () => {
  const store = new MemoryStore();
  const state = new State(store);

  // Suppose u1's member record already has 'u1_fresh_handle'
  // But stale target handle in githubLinks still points to u1
  await store.set('members', 'u1', { id: 'u1', github: { username: 'u1_fresh_handle' } });
  await store.set('githubLinks', 'stale_handle', { userId: 'u1', username: 'stale_handle' });
  await store.set('githubLinks', 'u1_fresh_handle', { userId: 'u1', username: 'u1_fresh_handle' });

  // Admin overrides stale_handle to u2
  await state.linkGithub('u2', 'stale_handle', { override: true });

  // u2 now owns stale_handle
  assert.equal((await state.githubOwner('stale_handle')).userId, 'u2');

  // u1's legitimate current handle MUST NOT be wiped!
  const u1Member = await state.getMember('u1');
  assert.equal(u1Member.github?.username, 'u1_fresh_handle', 'Legitimate handle was preserved');
  assert.equal((await state.githubOwner('u1_fresh_handle')).userId, 'u1');
});

test('state: ownership changing between discovery and acquisition triggers retry and succeeds', async () => {
  const store = new MemoryStore();
  const state = new State(store);

  await state.saveMember('u1', { id: 'u1' });
  await state.saveMember('u2', { id: 'u2' });
  await state.linkGithub('u1', 'handle_x');

  let planCount = 0;
  const originalPlan = state.planGithubLocks.bind(state);

  // Hook planGithubLocks to simulate a race during the first attempt
  state.planGithubLocks = async (userId, username, opts) => {
    const plan = await originalPlan(userId, username, opts);
    planCount++;
    if (planCount === 1) {
      // Simulate that right before acquisition, another transaction changed u1's handle
      await store.set('members', 'u1', { id: 'u1', github: { username: 'intervening_handle' } });
      await store.set('githubLinks', 'intervening_handle', { userId: 'u1', username: 'intervening_handle' });
      await store.delete('githubLinks', 'handle_x');
    }
    return plan;
  };

  // u1 tries to link 'final_handle'
  await state.linkGithub('u1', 'final_handle');

  // Must have retried because planCount > 1
  assert.ok(planCount >= 2, `Expected retry, got ${planCount} attempts`);
  assert.equal((await state.githubOwner('final_handle')).userId, 'u1');
  assert.equal((await state.getMember('u1')).github.username, 'final_handle');
});

test('state: transaction rollback on conflict leaves zero uncommitted writes', async () => {
  const store = new MemoryStore();
  const state = new State(store);

  await state.saveMember('u1', { id: 'u1' });
  await state.saveMember('u2', { id: 'u2' });
  await state.linkGithub('u1', 'existing_handle');

  const beforeLinks = await store.list('githubLinks');
  const beforeMembers = await store.list('members');

  // u2 tries to link existing_handle without override -> conflict
  await assert.rejects(
    state.linkGithub('u2', 'existing_handle', { override: false }),
    /already linked to another member/
  );

  const afterLinks = await store.list('githubLinks');
  const afterMembers = await store.list('members');

  assert.deepEqual(afterLinks, beforeLinks, 'githubLinks unchanged');
  assert.deepEqual(afterMembers, beforeMembers, 'members unchanged');
});

test('state.linkGithub({ lock }): rejects when supplied lock set is missing target GitHub lock', async () => {
  const store = new MemoryStore();
  const state = new State(store);
  await state.saveMember('u1', { id: 'u1' });
  const leaseSet = await acquireOrderedLocks(store, 'test-owner', ['member:u1']);
  await assert.rejects(
    state.linkGithub('u1', 'target_handle', { lock: leaseSet }),
    /Supplied lock set is missing required lock: "github:target_handle"/
  );
  await leaseSet.release();
});

test('state.linkGithub({ lock }): rejects when supplied lock set is missing old-handle lock', async () => {
  const store = new MemoryStore();
  const state = new State(store);
  await state.saveMember('u1', { id: 'u1', github: { username: 'old_handle' } });
  await store.set('githubLinks', 'old_handle', { userId: 'u1', username: 'old_handle' });
  // Acquire locks only for member:u1 and github:new_handle, missing github:old_handle
  const leaseSet = await acquireOrderedLocks(store, 'test-owner', ['member:u1', 'github:new_handle']);
  await assert.rejects(
    state.linkGithub('u1', 'new_handle', { lock: leaseSet }),
    /Supplied lock set is missing required lock: "github:old_handle"/
  );
  await leaseSet.release();
});

test('state.linkGithub({ lock, override: true }): rejects when missing previous-owner member lock', async () => {
  const store = new MemoryStore();
  const state = new State(store);
  await state.saveMember('u1', { id: 'u1', github: { username: 'contested_handle' } });
  await store.set('githubLinks', 'contested_handle', { userId: 'u1', username: 'contested_handle' });
  await state.saveMember('u2', { id: 'u2' });
  // u2 overrides, missing member:u1 in lockSet
  const leaseSet = await acquireOrderedLocks(store, 'test-owner', ['member:u2', 'github:contested_handle']);
  await assert.rejects(
    state.linkGithub('u2', 'contested_handle', { override: true, lock: leaseSet }),
    /Supplied lock set is missing required lock: "member:u1"/
  );
  await leaseSet.release();
});

test('requests approval: join approval plans and holds complete lock set including GitHub handle', async () => {
  const s = await setupRequestsEnv();
  const req = await s.ctx.requests.createRequest({
    type: 'join',
    userId: 'stu1',
    pmId: s.pmA.id,
    teamId: s.t1.id,
    github: { username: 'stu1_gh' },
  });

  let acquiredLocks = null;
  const sOrigLink = s.state.linkGithub.bind(s.state);
  s.state.linkGithub = async (uid, gh, opts) => {
    acquiredLocks = opts?.lock?.leases?.map((l) => l.name);
    return sOrigLink(uid, gh, opts);
  };

  const ok = await runReq(s, 'button', s.inter('pmA', [], `req:approve:${req.id}`));
  assert.match(JSON.stringify(ok.log), /Roles and access have been applied/);

  assert.ok(acquiredLocks, 'lockSet was passed to linkGithub');
  assert.ok(acquiredLocks.includes('member:stu1'), 'held member lock');
  assert.ok(acquiredLocks.includes('github:stu1_gh'), 'held github target lock');
  assert.ok(acquiredLocks.includes(`pm:${s.pmA.id}`), 'held pm lock');
  assert.ok(acquiredLocks.includes(`team:${s.t1.id}`), 'held team lock');
});

test('requests approval: PM application approval plans and holds complete lock set including GitHub handle', async () => {
  const s = await setupRequestsEnv();
  const req = await s.ctx.requests.createRequest({
    type: 'pm_application',
    userId: 'applicant_pm',
    pmName: 'New PM Team',
    github: { username: 'applicant_pm_gh' },
  });

  let acquiredLocks = null;
  const sOrigLink = s.state.linkGithub.bind(s.state);
  s.state.linkGithub = async (uid, gh, opts) => {
    acquiredLocks = opts?.lock?.leases?.map((l) => l.name);
    return sOrigLink(uid, gh, opts);
  };

  const ok = await runReq(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`));
  assert.match(JSON.stringify(ok.log), /Approved\. Roles and access have been applied/);

  assert.ok(acquiredLocks, 'lockSet was passed to linkGithub');
  assert.ok(acquiredLocks.includes('member:applicant_pm'), 'held member lock');
  assert.ok(acquiredLocks.includes('github:applicant_pm_gh'), 'held github target lock');
  assert.ok(acquiredLocks.includes('reconcile'), 'held reconcile lock');
  assert.ok(acquiredLocks.some((l) => l.startsWith('pm:')), 'held pm lock');
});

test('requests approval: ownership changing between planning and acquisition triggers safe re-planning', async () => {
  const s = await setupRequestsEnv();
  const req = await s.ctx.requests.createRequest({
    type: 'join',
    userId: 'stu_race',
    pmId: s.pmA.id,
    teamId: s.t1.id,
    github: { username: 'stu_race_gh' },
  });

  let planCount = 0;
  const origPlan = s.state.planGithubLocks.bind(s.state);
  s.state.planGithubLocks = async (userId, username, opts) => {
    const plan = await origPlan(userId, username, opts);
    planCount++;
    if (planCount === 1) {
      // Race condition: member acquired an old handle right before approval acquired locks
      await s.store.set('members', userId, { id: userId, github: { username: 'race_old_handle' } });
      await s.store.set('githubLinks', 'race_old_handle', { userId, username: 'race_old_handle' });
    }
    return plan;
  };

  const ok = await runReq(s, 'button', s.inter('pmA', [], `req:approve:${req.id}`));
  assert.match(JSON.stringify(ok.log), /Roles and access have been applied/);
  assert.ok(planCount >= 2, `Expected re-planning retry, got ${planCount} attempts`);

  // Verify final state
  assert.equal((await s.state.githubOwner('stu_race_gh')).userId, 'stu_race');
  assert.equal(await s.state.githubOwner('race_old_handle'), null, 'old handle was cleaned up');
});

test('requests approval: concurrent approval and self-service linking cannot claim the same handle', async () => {
  const s = await setupRequestsEnv();
  await s.state.saveMember('stu_existing', { id: 'stu_existing', status: 'approved' });

  // Application with contested handle
  const req = await s.ctx.requests.createRequest({
    type: 'join',
    userId: 'applicant_race',
    pmId: s.pmA.id,
    teamId: s.t1.id,
    github: { username: 'contested_octo' },
  });

  // Run approval and direct self-service link concurrently
  const [approvalRes, selfLinkRes] = await Promise.allSettled([
    runReq(s, 'button', s.inter('pmA', [], `req:approve:${req.id}`)),
    s.state.linkGithub('stu_existing', 'contested_octo'),
  ]);

  const owner = await s.state.githubOwner('contested_octo');
  assert.ok(owner, 'One of the operations successfully claimed the handle');
  assert.ok(owner.userId === 'applicant_race' || owner.userId === 'stu_existing');

  if (owner.userId === 'applicant_race') {
    assert.equal(selfLinkRes.status, 'rejected', 'self-service link must have failed');
    assert.match(selfLinkRes.reason.message, /already linked|Failed to acquire locks/);
  } else {
    // Self-service won, so approval could not link the handle
    assert.match(JSON.stringify(approvalRes.value.log), /already linked|changed/);
  }
});

test('requests approval: concurrent PM application approval and self-service linking cannot claim the same handle', async () => {
  const s = await setupRequestsEnv();
  await s.state.saveMember('pm_contender', { id: 'pm_contender', status: 'approved' });

  // PM application with contested handle
  const req = await s.ctx.requests.createRequest({
    type: 'pm_application',
    userId: 'applicant_pm_race',
    pmName: 'Contested PM Team',
    github: { username: 'pm_contested_octo' },
  });

  // Run PM application approval and direct self-service link concurrently
  const [approvalRes, selfLinkRes] = await Promise.allSettled([
    runReq(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`)),
    s.state.linkGithub('pm_contender', 'pm_contested_octo'),
  ]);

  const owner = await s.state.githubOwner('pm_contested_octo');
  assert.ok(owner, 'One of the operations successfully claimed the handle');
  assert.ok(owner.userId === 'applicant_pm_race' || owner.userId === 'pm_contender');

  const contenderMember = await s.state.getMember('pm_contender');
  const applicantMember = await s.state.getMember('applicant_pm_race');
  const reqDoc = await s.store.get('requests', req.id);

  if (owner.userId === 'applicant_pm_race') {
    // PM application approval won
    assert.equal(selfLinkRes.status, 'rejected', 'self-service link must have failed');
    assert.match(selfLinkRes.reason.message, /already linked|Failed to acquire locks/);
    assert.equal(applicantMember.github?.username, 'pm_contested_octo');
    assert.equal(contenderMember.github, undefined, 'losing contender must not have github set');
    assert.equal(reqDoc.status, 'approved', 'winning PM application must be approved');
  } else {
    // Self-service won
    assert.equal(selfLinkRes.status, 'fulfilled', 'self-service link succeeded');
    assert.equal(contenderMember.github?.username, 'pm_contested_octo');
    // Ensure PM application approval failed safely without partial approval or mapping
    assert.match(JSON.stringify(approvalRes.value.log), /already linked|changed|Could not apply/);
    assert.notEqual(applicantMember?.github?.username, 'pm_contested_octo', 'losing applicant must not have github handle');
    assert.notEqual(reqDoc.status, 'approved', 'losing PM request must not be marked approved');
    assert.notEqual(applicantMember?.status, 'approved', 'losing applicant must not be marked approved member');
    const orphanPm = await s.state.pmByUser('applicant_pm_race');
    assert.equal(orphanPm, null, 'losing PM application must leave no PM record');
    const pmById = req.pmId ? await s.state.getPm(req.pmId) : null;
    assert.equal(pmById, null, 'losing PM application must leave no PM record by id');
  }
});

test('requests approval: PM application aborts before linking GitHub if applicant is already a PM or PM name is taken', async () => {
  const s = await setupRequestsEnv();
  await s.state.createPm({ name: 'Taken PM Name', discordUserId: 'existing_pm_user' });

  // 1. Conflict on PM name
  const req1 = await s.ctx.requests.createRequest({
    type: 'pm_application',
    userId: 'unlucky_applicant_1',
    pmName: 'Taken PM Name',
    github: { username: 'unlucky_applicant_1_gh' },
  });

  const res1 = await runReq(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req1.id}`));
  assert.match(JSON.stringify(res1.log), /already exists/);
  assert.equal(await s.state.githubOwner('unlucky_applicant_1_gh'), null, 'github handle must not be linked');
  const m1 = await s.state.getMember('unlucky_applicant_1');
  assert.equal(m1?.github, undefined, 'member github must remain undefined');
  const orphanPm1 = await s.state.pmByUser('unlucky_applicant_1');
  assert.equal(orphanPm1, null, 'no PM record must be created');

  // 2. Conflict on applicant already being a PM
  const req2 = await s.ctx.requests.createRequest({
    type: 'pm_application',
    userId: 'existing_pm_user',
    pmName: 'Unique New PM Name',
    github: { username: 'existing_pm_user_gh' },
  });

  const res2 = await runReq(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req2.id}`));
  assert.match(JSON.stringify(res2.log), /already a PM/);
  assert.equal(await s.state.githubOwner('existing_pm_user_gh'), null, 'github handle must not be linked');
  const m2 = await s.state.getMember('existing_pm_user');
  assert.equal(m2?.github, undefined, 'member github must remain undefined');
});

test('requests approval: GitHub link succeeds, createPm fails on first attempt, then retry reuses mapping and persisted pmId', async () => {
  const s = await setupRequestsEnv();

  const req = await s.ctx.requests.createRequest({
    type: 'pm_application',
    userId: 'applicant_pm_retry',
    pmName: 'Retry PM Team',
    github: { username: 'applicant_pm_retry_gh' },
  });

  // Inject failure into createPm on the first attempt
  let failCreatePmOnce = true;
  const origCreatePm = s.state.createPm.bind(s.state);
  s.state.createPm = async (data, opts) => {
    if (failCreatePmOnce && data.discordUserId === 'applicant_pm_retry') {
      failCreatePmOnce = false;
      throw new Error('Simulated transient storage failure during createPm');
    }
    return origCreatePm(data, opts);
  };

  // Attempt 1: Should fail during createPm
  const res1 = await runReq(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`));
  assert.match(JSON.stringify(res1.log), /Simulated transient storage failure during createPm|Could not apply this request/);

  // 1. Verify the request remains pending
  const reqAfterFail = await s.store.get('requests', req.id);
  assert.equal(reqAfterFail.status, 'pending', 'request must remain pending after createPm failure');

  // 2. Verify the GitHub mapping remains correctly owned by the applicant
  const ghOwnerAfterFail = await s.state.githubOwner('applicant_pm_retry_gh');
  assert.equal(ghOwnerAfterFail?.userId, 'applicant_pm_retry', 'GitHub handle must remain linked to the applicant');
  const memberAfterFail = await s.state.getMember('applicant_pm_retry');
  assert.equal(memberAfterFail?.github?.username, 'applicant_pm_retry_gh', 'member must have github handle recorded');
  assert.notEqual(memberAfterFail?.status, 'approved', 'member must not be marked approved before PM creation succeeds');

  // 3. Verify the original pmId remains persisted
  const persistedPmId = reqAfterFail.pmId;
  assert.ok(persistedPmId, 'pmId must be persisted on the request document');
  const pmBeforeRetry = await s.state.getPm(persistedPmId);
  assert.equal(pmBeforeRetry, null, 'PM record must not exist yet');

  // Attempt 2: Retry approval without injected failure
  const res2 = await runReq(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`));
  assert.match(JSON.stringify(res2.log), /Approved/);

  // 4. Verify existing mapping is reused, the same PM ID is created, and exactly one PM record exists
  const ghOwnerAfterRetry = await s.state.githubOwner('applicant_pm_retry_gh');
  assert.equal(ghOwnerAfterRetry?.userId, 'applicant_pm_retry', 'GitHub handle mapping is still owned by applicant');
  const pmAfterRetry = await s.state.getPm(persistedPmId);
  assert.ok(pmAfterRetry, 'PM record must exist with the same persisted pmId');
  assert.equal(pmAfterRetry.id, persistedPmId);
  assert.equal(pmAfterRetry.discordUserId, 'applicant_pm_retry');
  assert.equal(pmAfterRetry.name, 'Retry PM Team');

  const allPmsForUser = (await s.state.pms()).filter((p) => p.discordUserId === 'applicant_pm_retry');
  assert.equal(allPmsForUser.length, 1, 'exactly one PM record must exist for the applicant');

  // 5. Verify final request/member state is correct
  const reqFinal = await s.store.get('requests', req.id);
  assert.equal(reqFinal.status, 'approved', 'request must be marked approved');
  const memberFinal = await s.state.getMember('applicant_pm_retry');
  assert.equal(memberFinal.status, 'approved', 'member must be marked approved');
  assert.equal(memberFinal.role, 'pm', 'member must have role pm');
  assert.equal(memberFinal.pmId, persistedPmId, 'member must reference the created pmId');
});

test('requests approval: concurrent PM applications with the same slug result in exactly one approval and zero orphan state', async () => {
  const s = await setupRequestsEnv();

  // Create two distinct applicants
  const req1 = await s.ctx.requests.createRequest({
    type: 'pm_application',
    userId: 'slug_racer_1',
    pmName: 'Shared Slug Team',
    github: { username: 'slug_racer_1_gh' },
  });

  const req2 = await s.ctx.requests.createRequest({
    type: 'pm_application',
    userId: 'slug_racer_2',
    pmName: 'Shared Slug Team', // exact same PM name / slug
    github: { username: 'slug_racer_2_gh' },
  });

  const inter1 = s.inter('adm', [ADMIN], `req:approve:${req1.id}`);
  const inter2 = s.inter('adm', [ADMIN], `req:approve:${req2.id}`);

  // Run both approval handlers concurrently
  const [res1, res2] = await Promise.allSettled([
    runReq(s, 'button', inter1),
    runReq(s, 'button', inter2),
  ]);

  // Both promises settle
  assert.equal(res1.status, 'fulfilled');
  assert.equal(res2.status, 'fulfilled');

  const reqDoc1 = await s.store.get('requests', req1.id);
  const reqDoc2 = await s.store.get('requests', req2.id);

  const isApproved1 = reqDoc1.status === 'approved';
  const isApproved2 = reqDoc2.status === 'approved';

  // Exactly one approval succeeds
  assert.ok(
    (isApproved1 && !isApproved2) || (!isApproved1 && isApproved2),
    `Exactly one request must be approved (req1: ${reqDoc1.status}, req2: ${reqDoc2.status})`
  );

  const winningReq = isApproved1 ? reqDoc1 : reqDoc2;
  const losingReq = isApproved1 ? reqDoc2 : reqDoc1;
  const winningUser = isApproved1 ? 'slug_racer_1' : 'slug_racer_2';
  const losingUser = isApproved1 ? 'slug_racer_2' : 'slug_racer_1';
  const winningGh = isApproved1 ? 'slug_racer_1_gh' : 'slug_racer_2_gh';
  const losingGh = isApproved1 ? 'slug_racer_2_gh' : 'slug_racer_1_gh';
  const losingInter = isApproved1 ? inter2 : inter1;

  // Verify losing error message
  assert.match(JSON.stringify(losingInter.log), /already exists|Another approval or role operation is in progress/);

  // Exactly one PM record exists for that slug
  const pmsWithSlug = (await s.state.pms()).filter((p) => p.slug === 'shared-slug-team');
  assert.equal(pmsWithSlug.length, 1, 'exactly one PM record must exist for the slug');
  assert.equal(pmsWithSlug[0].discordUserId, winningUser);

  // Winning applicant state
  assert.equal(await s.state.githubOwner(winningGh).then((o) => o?.userId), winningUser);
  const winningMember = await s.state.getMember(winningUser);
  assert.equal(winningMember.status, 'approved');
  assert.equal(winningMember.role, 'pm');
  assert.equal(winningMember.pmId, pmsWithSlug[0].id);

  // Losing applicant receives no GitHub mapping from the failed approval and has no PM record
  assert.equal(await s.state.githubOwner(losingGh), null, 'losing applicant must have no github mapping');
  const losingMember = await s.state.getMember(losingUser);
  assert.equal(losingMember?.github, undefined, 'losing member github must remain undefined');
  assert.notEqual(losingMember?.status, 'approved', 'losing member must not be approved');
  const losingPm = await s.state.pmByUser(losingUser);
  assert.equal(losingPm, null, 'losing applicant must have no PM record');

  // Verify both requests have consistent statuses
  assert.equal(winningReq.status, 'approved');
  assert.notEqual(losingReq.status, 'approved', 'losing request must not be approved');
});


