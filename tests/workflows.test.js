import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers/env.js';
import { Auth } from '../src/core/auth.js';
import { RetryQueue } from '../src/core/queue.js';
import { Router } from '../src/core/router.js';
import { KEYS } from '../src/core/structure.js';
import { register as registerRequests } from '../src/features/requests.js';

const GRID = '1568690888413282396'; const ADMIN = '1568690393824891141';

async function setup() {
  const env = makeEnv(); const { state, store, reconciler, audit } = env;
  const t1 = await state.createTeam({ name: 'Frontend' }); const t2 = await state.createTeam({ name: 'Backend' });
  const pmA = await state.createPm({ name: 'Asha Rao', discordUserId: 'pmA' }); const pmB = await state.createPm({ name: 'Ravi K', discordUserId: 'pmB' });
  await state.updatePm(pmA.id, { teamIds: [t1.id, t2.id] }); await state.updatePm(pmB.id, { teamIds: [t1.id] });
  await reconciler.run('seed');
  reconciler._ipdcId = (await store.get('registry', KEYS.roleIpdc)).id;
  const sent = []; const edits = []; const dms = [];
  const channelFor = async (key) => ({ id: `ch-${key}`, send: async (p) => { sent.push({ key, p }); return { id: `msg${sent.length}` }; } });
  const applied = []; let failRoles = false;
  const roles = {
    idFor: (k) => reconciler.getObjectId(k),
    memberRoleKeys: async ({ pmId, teamId }) => ({ ipdc: await reconciler.getObjectId(KEYS.roleIpdc), ...(pmId && { pm: await reconciler.getObjectId(KEYS.pmRole(pmId)) }), ...(teamId && { team: await reconciler.getObjectId(KEYS.teamRole(teamId)) }) }),
    apply: async (u, d) => { if (failRoles) throw new Error('discord down'); applied.push({ u, ...d }); },
  };
  const client = { channels: { fetch: async () => ({ messages: { fetch: async () => ({ edit: async (p) => edits.push(p) }) }, permissionOverwrites: { delete: async () => {} } }) }, users: { fetch: async (id) => ({ send: async (p) => dms.push({ id, p }) }) } };
  const queue = new RetryQueue(store);
  const auth = new Auth({ ids: { grid: GRID, admin: ADMIN, get ipdc() { return reconciler._ipdcId; } }, getSettings: () => state.settings() });
  const github = { enabled: true };
  const ctx = { ...env, auth, queue, roles, client, messages: { channelFor }, github, cfg: { ...env.cfg, discord: { guildId: 'g' } } };
  const router = new Router(); registerRequests(router, ctx);
  const handler = (kind, id) => router._find(router.maps[kind], id);
  const inter = (userId, roleIds, customId, extra = {}) => { const log = []; return { log, user: { id: userId, tag: `${userId}#0` }, member: { roleIds }, customId, replied: false, deferred: false, deferReply: async function () { this.deferred = true; }, editReply: async function (p) { log.push(p); }, reply: async function (p) { log.push(p); this.replied = true; }, followUp: async (p) => log.push(p), showModal: async (m) => log.push({ modal: m }), ...extra }; };
  return { ...env, queue, ctx, router, sent, edits, dms, applied, handler, inter, t1, t2, pmA, pmB, setFail: (v) => { failRoles = v; } };
}
const text = (i) => JSON.stringify(i.log);
const run = async (s, kind, i) => { const f = s.handler(kind, i.customId); await f.fn(i, f.args, s.ctx); return i; };

test('join: only the assigned PM can approve; roles = IPDC + team + PM; github linked; double-approve blocked', async () => {
  const s = await setup();
  const req = await s.ctx.requests.createRequest({ type: 'join', userId: 'stu', pmId: s.pmA.id, teamId: s.t1.id, github: { username: 'stu-gh' } });
  assert.equal(s.sent[0].key, KEYS.pmControl(s.pmA.id), 'routed to the selected PM control channel only');
  // other PM, plain member, and ADMIN (no grant) are denied
  for (const [uid, roles] of [['pmB', []], ['rand', []], ['adm', [ADMIN]]]) {
    const i = await run(s, 'button', s.inter(uid, roles, `req:approve:${req.id}`));
    assert.match(text(i), /not authorized/i, `${uid} denied`);
  }
  assert.equal(s.applied.length, 0);
  const ok = await run(s, 'button', s.inter('pmA', [], `req:approve:${req.id}`));
  assert.match(text(ok), /Roles and access have been applied/);
  const ids = s.applied[0]; assert.equal(ids.u, 'stu');
  assert.equal(ids.add.length, 3);
  assert.ok(ids.add.includes(await s.reconciler.getObjectId(KEYS.roleIpdc)) && ids.add.includes(await s.reconciler.getObjectId(KEYS.teamRole(s.t1.id))) && ids.add.includes(await s.reconciler.getObjectId(KEYS.pmRole(s.pmA.id))));
  const m = await s.state.getMember('stu'); assert.equal(m.status, 'approved'); assert.equal(m.pmId, s.pmA.id);
  assert.equal((await s.state.githubOwner('stu-gh')).userId, 'stu');
  assert.equal((await s.store.get('requests', req.id)).status, 'approved');
  assert.match(text(await run(s, 'button', s.inter('pmA', [], `req:approve:${req.id}`))), /already approved/);
  assert.equal(s.dms.length, 1, 'applicant notified');
});

test('join: GRID can override; mapping removed before approval blocks it', async () => {
  const s = await setup();
  const req = await s.ctx.requests.createRequest({ type: 'join', userId: 'stu', pmId: s.pmB.id, teamId: s.t1.id, github: { username: 'x1' } });
  await s.state.updatePm(s.pmB.id, { teamIds: [] });
  assert.match(text(await run(s, 'button', s.inter('g', [GRID], `req:approve:${req.id}`))), /no longer valid/);
  assert.equal((await s.store.get('requests', req.id)).status, 'pending');
  await s.state.updatePm(s.pmB.id, { teamIds: [s.t1.id] });
  assert.match(text(await run(s, 'button', s.inter('g', [GRID], `req:approve:${req.id}`))), /Approved/);
});

test('role assignment failure is queued for retry instead of lost', async () => {
  const s = await setup(); s.setFail(true);
  const req = await s.ctx.requests.createRequest({ type: 'join', userId: 'stu', pmId: s.pmA.id, teamId: s.t2.id, github: { username: 'q' } });
  const i = await run(s, 'button', s.inter('pmA', [], `req:approve:${req.id}`));
  assert.match(text(i), /queued for automatic retry/);
  const jobs = await s.store.list('queue'); assert.equal(jobs.filter((j) => j.type === 'roles.apply').length, 1);
  s.setFail(false); for (const j of jobs) await s.store.merge('queue', j.id, { nextAt: 0 });
  assert.equal(await s.queue.process(), 1); assert.equal(s.applied.length, 1);
});

test('PM application goes to #admin-approvals; PMs and members cannot approve; ADMIN can; PM entity + roles created', async () => {
  const s = await setup();
  const req = await s.ctx.requests.createRequest({ type: 'pm_application', userId: 'newpm', pmName: 'Neha Shah', github: { username: 'nehas' } });
  assert.equal(s.sent.at(-1).key, 'ch:admin-approvals');
  assert.match(text(await run(s, 'button', s.inter('pmA', [], `req:approve:${req.id}`))), /not authorized/i);
  assert.match(text(await run(s, 'button', s.inter('stu', [], `req:approve:${req.id}`))), /not authorized/i);
  assert.match(text(await run(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`))), /Approved/);
  const pm = await s.state.pmByUser('newpm'); assert.equal(pm.name, 'Neha Shah');
  assert.ok(await s.reconciler.getObjectId(KEYS.pmRole(pm.id)), 'PM-name role created');
  assert.ok(s.adapter.byName('Neha Shah').length >= 1, 'PM category created');
  assert.equal(s.applied.at(-1).add.length, 4, 'IPDC + PM-name role + all valid active team roles');
});

test('same-PM team change: current PM decides; old role removed, IPDC/PM roles untouched', async () => {
  const s = await setup();
  await s.state.saveMember('stu', { id: 'stu', status: 'approved', role: 'member', pmId: s.pmA.id, teamId: s.t1.id });
  const req = await s.ctx.requests.createRequest({ type: 'team_change', userId: 'stu', pmId: s.pmA.id, teamId: s.t1.id, newTeamId: s.t2.id });
  assert.equal(s.sent.at(-1).key, KEYS.pmControl(s.pmA.id));
  assert.match(text(await run(s, 'button', s.inter('pmB', [], `req:approve:${req.id}`))), /not authorized/i);
  await run(s, 'button', s.inter('pmA', [], `req:approve:${req.id}`));
  const a = s.applied.at(-1); assert.equal(a.add.length, 1); assert.equal(a.remove.length, 1);
  assert.equal(a.add[0], await s.reconciler.getObjectId(KEYS.teamRole(s.t2.id))); assert.equal(a.remove[0], await s.reconciler.getObjectId(KEYS.teamRole(s.t1.id)));
  assert.equal((await s.state.getMember('stu')).teamId, s.t2.id);
});

test('cross-PM transfer: admin approval; removes old PM+team roles, adds new; PM A cannot approve', async () => {
  const s = await setup();
  await s.state.saveMember('stu', { id: 'stu', status: 'approved', role: 'member', pmId: s.pmA.id, teamId: s.t2.id });
  const req = await s.ctx.requests.createRequest({ type: 'pm_transfer', userId: 'stu', pmId: s.pmA.id, teamId: s.t2.id, newPmId: s.pmB.id, newTeamId: s.t1.id });
  assert.equal(s.sent.at(-1).key, 'ch:admin-approvals');
  assert.match(text(await run(s, 'button', s.inter('pmA', [], `req:approve:${req.id}`))), /not authorized/i);
  assert.equal((await s.state.getMember('stu')).pmId, s.pmA.id, 'old assignment intact until approval');
  await run(s, 'button', s.inter('g', [GRID], `req:approve:${req.id}`));
  const a = s.applied.at(-1); assert.equal(a.add.length, 2); assert.equal(a.remove.length, 2);
  assert.ok(a.remove.includes(await s.reconciler.getObjectId(KEYS.pmRole(s.pmA.id))));
  assert.ok(a.add.includes(await s.reconciler.getObjectId(KEYS.pmRole(s.pmB.id))));
  assert.equal((await s.state.getMember('stu')).pmId, s.pmB.id);
});

test('rejection opens a modal for authorized users only and records the audit trail', async () => {
  const s = await setup();
  const req = await s.ctx.requests.createRequest({ type: 'join', userId: 'stu', pmId: s.pmA.id, teamId: s.t1.id, github: { username: 'zz' } });
  assert.match(text(await run(s, 'button', s.inter('rand', [], `req:reject:${req.id}`))), /not authorized/i);
  const i = await run(s, 'button', s.inter('pmA', [], `req:reject:${req.id}`)); assert.ok(i.log[0].modal);
  const sub = s.inter('pmA', [], `req:rejectm:${req.id}`, { fields: { getTextInputValue: () => 'Not a fit' } });
  await run(s, 'modal', sub);
  const r = await s.store.get('requests', req.id); assert.equal(r.status, 'rejected'); assert.equal(r.reason, 'Not a fit');
  assert.equal(s.applied.length, 0, 'no roles on rejection');
  const actions = (await s.audit.recent(50)).map((e) => e.action);
  assert.ok(actions.includes('request.created.join') && actions.includes('request.rejected.join') && actions.includes('authz.denied'));
});

test('PM role resolution returns null: approval must not finalize', async () => {
  const s = await setup();
  const req = await s.ctx.requests.createRequest({ type: 'pm_application', userId: 'pm_null_role', pmName: 'Fail PM' });
  // Mock reconciler.ensureRole to return null
  s.reconciler.ensureRole = async () => null;
  const i = await run(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`));
  assert.match(text(i), /Could not apply this request/);
  const r = await s.store.get('requests', req.id);
  assert.equal(r.status, 'pending', 'request must remain pending');
  assert.equal(s.applied.length, 0, 'no roles applied');
});

test('Stale/deleted PM role registry ID: stale ID must not be applied', async () => {
  const s = await setup();
  const pmId = 'pm_stale_entity_id';
  const req = await s.ctx.requests.createRequest({ type: 'pm_application', pmId, userId: 'pm_stale', pmName: 'Stale PM' });
  // Pre-seed a stale registry ID for this PM's role that does not exist in adapter
  await s.store.set('registry', KEYS.pmRole(pmId), { key: KEYS.pmRole(pmId), type: 'role', id: 'dead_stale_role_id' });
  assert.equal(await s.adapter.getRole('dead_stale_role_id'), null);

  await run(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`));
  const a = s.applied.find((x) => x.u === 'pm_stale');
  assert.ok(a, 'roles applied');
  assert.equal(a.add.includes('dead_stale_role_id'), false, 'stale ID was not applied');
  const freshRoleId = await s.reconciler.getObjectId(KEYS.pmRole(pmId));
  assert.ok(freshRoleId && freshRoleId !== 'dead_stale_role_id', 'fresh role ID created in registry');
  assert.ok(a.add.includes(freshRoleId), 'freshly verified role ID was applied');
});

test('Active team role missing during initial resolution: approval must not silently omit it', async () => {
  const s = await setup();
  // Create an active team whose role cannot be resolved
  const tBad = await s.state.createTeam({ name: 'Unresolvable Team' });
  const req = await s.ctx.requests.createRequest({ type: 'pm_application', userId: 'pm_missing_team', pmName: 'Team Test PM' });
  // Override ensureRole to return null specifically for tBad's team role
  const origEnsure = s.reconciler.ensureRole.bind(s.reconciler);
  s.reconciler.ensureRole = async (key, opts) => {
    if (key === KEYS.teamRole(tBad.id)) return null;
    return origEnsure(key, opts);
  };
  const i = await run(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`));
  assert.match(text(i), /Could not apply this request/);
  const r = await s.store.get('requests', req.id);
  assert.equal(r.status, 'pending', 'request remains pending when active team role cannot be resolved');
  assert.equal(s.applied.length, 0, 'no roles applied');
});

test('Successful PM approval: all required roles are applied and workspace does not duplicate the role mutation', async () => {
  const s = await setup();
  const req = await s.ctx.requests.createRequest({ type: 'pm_application', userId: 'pm_clean', pmName: 'Clean PM' });
  s.applied.length = 0;
  await run(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`));
  const pm = await s.state.pmByUser('pm_clean');
  const pmRoleId = await s.reconciler.getObjectId(KEYS.pmRole(pm.id));
  const t1RoleId = await s.reconciler.getObjectId(KEYS.teamRole(s.t1.id));
  const t2RoleId = await s.reconciler.getObjectId(KEYS.teamRole(s.t2.id));
  const ipdcRoleId = await s.reconciler.getObjectId(KEYS.roleIpdc);

  const pmApplies = s.applied.filter((x) => x.u === 'pm_clean');
  assert.equal(pmApplies.length, 1, 'exactly 1 roles.apply call during approval (no workspace duplication)');
  assert.ok(pmApplies[0].add.includes(pmRoleId), 'includes PM personal role');
  assert.ok(pmApplies[0].add.includes(t1RoleId), 'includes team 1 role');
  assert.ok(pmApplies[0].add.includes(t2RoleId), 'includes team 2 role');
  assert.ok(pmApplies[0].add.includes(ipdcRoleId), 'includes IPDC role');
});

test('Protected records alongside valid active teams: protected records excluded and PM approval succeeds', async () => {
  const s = await setup();
  // Add protected records and inactive teams alongside valid active teams s.t1 and s.t2
  await s.state.createTeam({ name: 'IPDC GRID' });
  await s.state.createTeam({ name: 'admin' });
  await s.store.set('teams', GRID, { id: GRID, name: 'Grid Team', status: 'active' });
  await s.state.createTeam({ name: 'Removed Team', status: 'removed' });
  await s.store.set('teams', 'team_deleting', { id: 'team_deleting', name: 'Deleting Team', status: 'deleting' });

  // A team whose registered role is a protected system role (ADMIN)
  const adminRoleTeam = await s.state.createTeam({ name: 'Admin Role Team' });
  await s.store.set('registry', KEYS.teamRole(adminRoleTeam.id), { key: KEYS.teamRole(adminRoleTeam.id), type: 'role', id: ADMIN });

  const req = await s.ctx.requests.createRequest({ type: 'pm_application', userId: 'pm_with_protected', pmName: 'Protected Test PM' });
  s.applied.length = 0;

  await run(s, 'button', s.inter('adm', [ADMIN], `req:approve:${req.id}`));

  const r = await s.store.get('requests', req.id);
  assert.equal(r.status, 'approved', 'request must be approved successfully');

  const pm = await s.state.pmByUser('pm_with_protected');
  const pmRoleId = await s.reconciler.getObjectId(KEYS.pmRole(pm.id));
  const t1RoleId = await s.reconciler.getObjectId(KEYS.teamRole(s.t1.id));
  const t2RoleId = await s.reconciler.getObjectId(KEYS.teamRole(s.t2.id));
  const ipdcRoleId = await s.reconciler.getObjectId(KEYS.roleIpdc);

  const pmApplies = s.applied.filter((x) => x.u === 'pm_with_protected');
  assert.equal(pmApplies.length, 1, 'exactly 1 roles.apply call');
  assert.ok(pmApplies[0].add.includes(pmRoleId), 'includes PM personal role');
  assert.ok(pmApplies[0].add.includes(t1RoleId), 'includes team 1 role');
  assert.ok(pmApplies[0].add.includes(t2RoleId), 'includes team 2 role');
  assert.ok(pmApplies[0].add.includes(ipdcRoleId), 'includes IPDC role');

  // Verify protected roles are never included
  assert.equal(pmApplies[0].add.includes(ADMIN), false, 'never includes ADMIN role');
  assert.equal(pmApplies[0].add.includes(GRID), false, 'never includes GRID role');
});
