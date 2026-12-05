import test from 'node:test';
import assert from 'node:assert/strict';
import { Monitoring, monthKeyIST, monthsBetween } from '../src/github/monitoring.js';
import { Scheduler } from '../src/scheduler.js';
import { GitHubClient } from '../src/github/client.js';
import { Activity } from '../src/github/activity.js';
import { monthGridDays, renderHeatmaps } from '../src/github/render.js';
import { MemoryStore } from '../src/storage/memory.js';
import { State } from '../src/core/state.js';
import { Audit } from '../src/core/audit.js';
import { Router } from '../src/core/router.js';
import { Messages } from '../src/core/messages.js';
import { register as registerGithub } from '../src/features/github.js';
import { KEYS } from '../src/core/structure.js';
import { dayKeyIST } from '../src/utils/misc.js';

const DAY = 86400000;
const GRID = '1568690888413282396';
const ADMIN = '1568690393824891141';

function setupMonitoringEnv() {
  const store = new MemoryStore();
  const state = new State(store);
  const audit = new Audit(store);
  const sentMessages = new Map();

  const client = {
    guilds: {
      cache: {
        get: () => ({
          members: {
            cache: new Map([
              ['u1', { displayName: 'Alice' }],
              ['u2', { displayName: 'Bob' }],
              ['u3', { displayName: 'Charlie' }],
            ]),
            fetch: async () => {},
          },
        }),
      },
    },
  };

  const messages = {
    channelFor: async (key) => ({
      key,
      send: async (payload) => {
        const list = sentMessages.get(key) || [];
        list.push(payload);
        sentMessages.set(key, list);
        return { id: `msg_${Date.now()}` };
      },
    }),
  };

  const ctx = {
    store,
    state,
    audit,
    client,
    messages,
    cfg: { discord: { guildId: 'test_guild' } },
    github: { enabled: true },
    health: { record: () => {} },
  };

  const monitoring = new Monitoring(ctx);
  return { store, state, audit, client, messages, sentMessages, ctx, monitoring };
}

// ==============================================================================
// 1. MONITORING PAYLOADS TESTS
// ==============================================================================

test('monitoring: heatmapPayload generates sorted heatmaps, attachments, and buttons', async () => {
  const { monitoring, state } = setupMonitoringEnv();
  await state.saveSettings({ maxHeatmapMembersInline: 12, heatmapWeeks: 20 });

  const members = [
    { id: 'u1', github: { username: 'alice_gh' }, status: 'approved' },
    { id: 'u2', github: { username: 'bob_gh' }, status: 'approved' },
  ];

  const cals = new Map([
    ['u1', { username: 'alice_gh', source: 'github', total: 42, counts: new Map([['2026-11-01', 5]]) }],
    ['u2', { username: 'bob_gh', source: 'github', total: 99, counts: new Map([['2026-11-01', 12]]) }],
  ]);

  const payload = await monitoring.heatmapPayload(cals, members);
  assert.equal(payload.embeds.length, 1);
  const emb = payload.embeds[0];
  assert.equal(emb.data.title, 'GITHUB CONTRIBUTION HEATMAPS');
  assert.match(emb.data.description, /2 registered members/);

  // Files verification
  assert.equal(payload.files.length, 1);
  assert.equal(payload.files[0].name, 'heatmaps.png');
  assert.ok(payload.hashExtra, 'Has hashExtra');

  // Interactive buttons & select menu
  assert.equal(payload.components.length, 2);
  const btnRow = payload.components[0];
  const customIds = btnRow.components.map((c) => c.data.custom_id);
  assert.ok(customIds.includes('gh:browse:0'));
  assert.ok(customIds.includes('gh:mine'));

  const selectRow = payload.components[1];
  assert.equal(selectRow.components[0].data.custom_id, 'gh:member');
});

test('monitoring: heatmapPayload handles empty members and unlinked users gracefully', async () => {
  const { monitoring } = setupMonitoringEnv();
  const payload = await monitoring.heatmapPayload(new Map(), []);
  assert.equal(payload.embeds.length, 1);
  assert.match(payload.embeds[0].data.description, /0 registered members/);
  assert.equal(payload.files[0].name, 'heatmaps.png');
});

test('monitoring: heatmapPayload supports ephemeral pagination controls', async () => {
  const { monitoring, state } = setupMonitoringEnv();
  await state.saveSettings({ maxHeatmapMembersInline: 1, heatmapWeeks: 20 });

  const members = [
    { id: 'u1', github: { username: 'alice_gh' }, status: 'approved' },
    { id: 'u2', github: { username: 'bob_gh' }, status: 'approved' },
  ];
  const cals = new Map([
    ['u1', { username: 'alice_gh', source: 'github', total: 10, counts: new Map() }],
    ['u2', { username: 'bob_gh', source: 'github', total: 20, counts: new Map() }],
  ]);

  // Page 0 (first page): previous disabled, next enabled
  const p0 = await monitoring.heatmapPayload(cals, members, { page: 0, per: 1, ephemeral: true });
  assert.match(p0.embeds[0].data.description, /page 1 of 2/);
  const p0Btns = p0.components[0].components;
  assert.equal(p0Btns[0].data.disabled, true, 'previous disabled on page 0');
  assert.equal(p0Btns[1].data.disabled, false, 'next enabled on page 0');

  // Page 1 (last page): previous enabled, next disabled
  const p1 = await monitoring.heatmapPayload(cals, members, { page: 1, per: 1, ephemeral: true });
  assert.match(p1.embeds[0].data.description, /page 2 of 2/);
  const p1Btns = p1.components[0].components;
  assert.equal(p1Btns[0].data.disabled, false, 'previous enabled on last page');
  assert.equal(p1Btns[1].data.disabled, true, 'next disabled on last page');
});

test('monitoring: leaderboardPayload ranks members and handles empty state', () => {
  const { monitoring } = setupMonitoringEnv();
  const members = [
    { id: 'u1', github: { username: 'alice' } },
    { id: 'u2', github: { username: 'bob' } },
  ];
  const names = new Map([['u1', 'Alice'], ['u2', 'Bob']]);

  const today = dayKeyIST(new Date());
  const oldDate = dayKeyIST(new Date(Date.now() - 40 * DAY));

  const cals = new Map([
    ['u1', { total: 15, source: 'github', counts: new Map([[today, 15]]) }],
    ['u2', { total: 50, source: 'github', counts: new Map([[today, 5], [oldDate, 45]]) }],
  ]);

  // Over 30-day window: u1 has 15 (ranks 1st), u2 has 5 within window (ranks 2nd)
  const payload = monitoring.leaderboardPayload(cals, members, names, 30);
  assert.equal(payload.embeds.length, 1);
  const emb = payload.embeds[0];
  assert.equal(emb.data.title, 'CONTRIBUTION LEADERBOARD — LAST 30 DAYS');
  assert.match(emb.data.description, /\*\*1\.\*\* <@u1> — 15/);
  assert.match(emb.data.description, /\*\*2\.\*\* <@u2> — 5/);

  // Empty leaderboard
  const empty = monitoring.leaderboardPayload(new Map(), [], names, 30);
  assert.match(empty.embeds[0].data.description, /No linked GitHub activity yet\./);
});

test('monitoring: serverActivityPayload summarizes multiple PM teams with AI line and error states', async () => {
  const { monitoring } = setupMonitoringEnv();

  const now = Date.now();
  const snaps = [
    {
      pmId: 'pm1',
      pmName: 'Alpha Project',
      ok: true,
      repo: 'org/alpha',
      commits: [
        { sha: 'c1', message: 'feat: add login', date: new Date(now - 1 * DAY).toISOString(), branches: ['main'] },
        { sha: 'c2', message: 'fix: patch bug', date: new Date(now - 2 * DAY).toISOString(), branches: ['main'] },
      ],
      branches: [{ name: 'main' }],
      pulls: [
        { state: 'open', updatedAt: new Date(now).toISOString() },
        { state: 'merged', updatedAt: new Date(now).toISOString() },
      ],
    },
    {
      pmId: 'pm2',
      pmName: 'Beta Project',
      ok: false,
      error: 'repository not accessible to the GitHub App',
    },
  ];

  const payload = await monitoring.serverActivityPayload(snaps, 'AI insight: High velocity this week.');
  assert.equal(payload.embeds.length, 1);
  const emb = payload.embeds[0];
  assert.equal(emb.data.title, 'SERVER ACTIVITY');
  assert.match(emb.data.description, /2 PM teams — 2 commits across all monitored repositories/);
  assert.match(emb.data.description, /AI insight: High velocity this week\./);

  assert.equal(emb.data.fields.length, 2);
  assert.equal(emb.data.fields[0].name, 'Alpha Project');
  assert.match(emb.data.fields[0].value, /2 commits \(7d\)/);
  assert.match(emb.data.fields[0].value, /PRs merged \(7d\): 1 \| open: 1 \| active branches: 1/);

  assert.equal(emb.data.fields[1].name, 'Beta Project');
  assert.match(emb.data.fields[1].value, /Monitoring unavailable: repository not accessible to the GitHub App/);

  // Empty snapshot test
  const emptyPayload = await monitoring.serverActivityPayload([], null);
  assert.match(emptyPayload.embeds[0].data.description, /0 PM teams — 0 commits/);
  assert.equal((emptyPayload.embeds[0].data.fields || []).length, 0);
});

// ==============================================================================
// 2. PM INACTIVITY ALERTS TESTS
// ==============================================================================

test('inactivityAlerts: alerts sent only to PM private control channel for inactive members', async () => {
  const { monitoring, state, store, sentMessages } = setupMonitoringEnv();

  const pm = await state.createPm({ name: 'Kavita Patel', discordUserId: 'kavita_user' });
  const now = Date.now();

  // Active member (has recent commit)
  await state.saveMember('mem_active', {
    id: 'mem_active',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'active_dev' },
    approvedAt: now - 30 * DAY,
  });

  // Inactive member (approved 20 days ago, no commits or activity)
  await state.saveMember('mem_inactive', {
    id: 'mem_inactive',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'inactive_dev' },
    approvedAt: now - 20 * DAY,
  });

  const snaps = [{
    pmId: pm.id,
    ok: true,
    commits: [
      { sha: 'c1', userId: 'mem_active', date: new Date(now - 1 * DAY).toISOString() },
    ],
  }];

  const cals = new Map();
  const settings = { inactivityDays: 7 };

  await monitoring.inactivityAlerts(snaps, cals, settings);

  const controlChannelKey = KEYS.pmControl(pm.id);
  const alertsSent = sentMessages.get(controlChannelKey);
  assert.ok(alertsSent, 'Message sent to PM control channel');
  assert.equal(alertsSent.length, 1);

  const alertEmb = alertsSent[0].embeds[0];
  assert.equal(alertEmb.data.title, 'INACTIVITY NOTICE');
  assert.match(alertEmb.data.description, /<@mem_inactive>/, 'Mentions inactive member');
  assert.doesNotMatch(alertEmb.data.description, /<@mem_active>/, 'Does not mention active member');

  // Verify persistence in alerts collection
  const alertRecord = await store.get('alerts', pm.id);
  assert.deepEqual(alertRecord.ids, ['mem_inactive']);

  // Verify audit log
  const auditLogs = await store.list('audit');
  const alertAudit = auditLogs.find((a) => a.action === 'monitoring.inactivity_alert');
  assert.ok(alertAudit);
  assert.equal(alertAudit.details.pmId, pm.id);
  assert.equal(alertAudit.details.count, 1);
});

test('inactivityAlerts: prevents duplicate alerts within the cooldown period', async () => {
  const { monitoring, state, store, sentMessages } = setupMonitoringEnv();

  const pm = await state.createPm({ name: 'Arjun Rao', discordUserId: 'arjun_user' });
  const now = Date.now();

  await state.saveMember('mem_in1', {
    id: 'mem_in1',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'in1' },
    approvedAt: now - 15 * DAY,
  });

  const snaps = [{ pmId: pm.id, ok: true, commits: [] }];
  const cals = new Map();
  const settings = { inactivityDays: 7 };

  // Run 1: Sends first alert
  await monitoring.inactivityAlerts(snaps, cals, settings);
  const controlKey = KEYS.pmControl(pm.id);
  assert.equal(sentMessages.get(controlKey).length, 1);

  // Run 2: Same inactive member set within 7 days -> suppressed
  await monitoring.inactivityAlerts(snaps, cals, settings);
  assert.equal(sentMessages.get(controlKey).length, 1, 'Duplicate alert was suppressed');

  // Add a newly inactive member -> fresh alert sent
  await state.saveMember('mem_in2', {
    id: 'mem_in2',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'in2' },
    approvedAt: now - 15 * DAY,
  });

  await monitoring.inactivityAlerts(snaps, cals, settings);
  assert.equal(sentMessages.get(controlKey).length, 2, 'Sent new alert when set expanded');
  const updatedRecord = await store.get('alerts', pm.id);
  assert.ok(updatedRecord.ids.includes('mem_in1') && updatedRecord.ids.includes('mem_in2'));
});

test('inactivityAlerts: failed channel resolution aborts before marking alert delivered', async () => {
  const { monitoring, state, store, messages } = setupMonitoringEnv();

  const pm = await state.createPm({ name: 'Meera Sen', discordUserId: 'meera_user' });
  await state.saveMember('mem_in', {
    id: 'mem_in',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'in_dev' },
    approvedAt: Date.now() - 20 * DAY,
  });

  // Simulate channel resolution failure (e.g. Discord API failure fetching channel)
  messages.channelFor = async () => {
    throw new Error('Discord channel lookup failed');
  };

  const snaps = [{ pmId: pm.id, ok: true, commits: [] }];
  await assert.rejects(
    monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 }),
    /Discord channel lookup failed/
  );

  // Verify alert was NOT recorded as delivered
  const record = await store.get('alerts', pm.id);
  assert.equal(record, null, 'Failed delivery did not mark alert as delivered');
});

test('inactivityAlerts: successful channel lookup followed by rejected channel.send does not persist delivery or audit', async () => {
  const { monitoring, state, store, messages } = setupMonitoringEnv();

  const pm = await state.createPm({ name: 'Meera Sen', discordUserId: 'meera_user' });
  await state.saveMember('mem_in', {
    id: 'mem_in',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'in_dev' },
    approvedAt: Date.now() - 20 * DAY,
  });

  // Channel lookup succeeds, but send() rejects (e.g. Discord API 500 error)
  messages.channelFor = async (key) => ({
    key,
    send: async () => {
      throw new Error('Discord API 500 error: Internal Server Error');
    },
  });

  const snaps = [{ pmId: pm.id, ok: true, commits: [] }];
  await monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 });

  // Verify alert state was NOT persisted
  const record = await store.get('alerts', pm.id);
  assert.equal(record, null, 'Failed send must not mark alert as delivered');

  // Verify audit event was NOT written
  const auditLogs = await store.list('audit');
  const alertAudit = auditLogs.find((a) => a.action === 'monitoring.inactivity_alert');
  assert.equal(alertAudit, undefined, 'No success audit event written on failed send');
});

test('inactivityAlerts: missing channel does not persist delivery', async () => {
  const { monitoring, state, store, messages } = setupMonitoringEnv();

  const pm = await state.createPm({ name: 'Dev Sharma', discordUserId: 'dev_user' });
  await state.saveMember('mem_in', {
    id: 'mem_in',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'in_dev' },
    approvedAt: Date.now() - 20 * DAY,
  });

  // Channel resolution returns null (channel deleted or missing)
  messages.channelFor = async () => null;

  const snaps = [{ pmId: pm.id, ok: true, commits: [] }];
  await monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 });

  const record = await store.get('alerts', pm.id);
  assert.equal(record, null, 'Missing channel must not mark alert as delivered');

  const auditLogs = await store.list('audit');
  assert.equal(auditLogs.find((a) => a.action === 'monitoring.inactivity_alert'), undefined);
});

test('inactivityAlerts: subsequent retry after a definite send failure can attempt delivery again', async () => {
  const { monitoring, state, store, messages, sentMessages } = setupMonitoringEnv();

  const pm = await state.createPm({ name: 'Rohan Gupta', discordUserId: 'rohan_user' });
  await state.saveMember('mem_in', {
    id: 'mem_in',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'in_dev' },
    approvedAt: Date.now() - 20 * DAY,
  });

  let shouldFail = true;
  messages.channelFor = async (key) => ({
    key,
    send: async (payload) => {
      if (shouldFail) throw new Error('Discord rate limit / temporary outage');
      const list = sentMessages.get(key) || [];
      list.push(payload);
      sentMessages.set(key, list);
      return { id: 'msg_success' };
    },
  });

  const snaps = [{ pmId: pm.id, ok: true, commits: [] }];
  const controlKey = KEYS.pmControl(pm.id);

  // Attempt 1: send fails
  await monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 });
  assert.equal(await store.get('alerts', pm.id), null, 'Attempt 1: Not recorded as delivered');
  assert.equal(sentMessages.get(controlKey)?.length || 0, 0, 'Attempt 1: No message delivered');

  // Attempt 2: retry succeeds (e.g. rate limit expired or API recovered)
  shouldFail = false;
  await monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 });

  assert.equal(sentMessages.get(controlKey)?.length, 1, 'Attempt 2: Successfully delivered alert message');
  const record = await store.get('alerts', pm.id);
  assert.ok(record, 'Attempt 2: Alert record persisted');
  assert.deepEqual(record.ids, ['mem_in']);

  const auditLogs = await store.list('audit');
  const alertAudit = auditLogs.find((a) => a.action === 'monitoring.inactivity_alert');
  assert.ok(alertAudit, 'Attempt 2: Audit event written');
  assert.equal(alertAudit.details.pmId, pm.id);

  // Attempt 3: 7-day cooldown prevents duplicate after successful delivery
  await monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 });
  assert.equal(sentMessages.get(controlKey)?.length, 1, 'Attempt 3: No duplicate alert sent');
});

test('inactivityAlerts: persistence failure after successful Discord send leaves alert unpersisted without crashing loop', async () => {
  const { monitoring, state, store, sentMessages } = setupMonitoringEnv();

  const pm = await state.createPm({ name: 'Vikram Seth', discordUserId: 'vikram_user' });
  await state.saveMember('mem_in', {
    id: 'mem_in',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'in_dev' },
    approvedAt: Date.now() - 20 * DAY,
  });

  const snaps = [{ pmId: pm.id, ok: true, commits: [] }];
  const controlKey = KEYS.pmControl(pm.id);

  // Hook store.set to reject when saving to 'alerts'
  const origSet = store.set.bind(store);
  let failPersistence = true;
  store.set = async (col, id, val) => {
    if (col === 'alerts' && failPersistence) {
      throw new Error('Firestore write failure during alert persistence');
    }
    return origSet(col, id, val);
  };

  // Run monitoring: channel.send resolves, but store.set('alerts', ...) rejects.
  // The try/catch block must log a warning and continue without crashing.
  await monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 });

  // Discord message was delivered successfully
  assert.equal(sentMessages.get(controlKey)?.length, 1, 'Discord message was delivered');

  // Alert state was not persisted in storage due to write failure
  const alertRecord = await store.get('alerts', pm.id);
  assert.equal(alertRecord, null, 'Alert state was not persisted');

  // Audit event was not logged because persistence failed beforehand in the try block
  const auditLogs = await store.list('audit');
  assert.equal(auditLogs.find((a) => a.action === 'monitoring.inactivity_alert'), undefined);

  // DOCUMENTATION OF AT-LEAST-ONCE BEHAVIOR:
  // Because the alert state was not persisted, a subsequent scheduled run does not know the message was sent,
  // and will attempt delivery again (resending the alert). This guarantees at-least-once delivery semantics
  // when persistence fails after a successful Discord send.
  failPersistence = false;
  await monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 });

  assert.equal(sentMessages.get(controlKey)?.length, 2, 'Subsequent run resends alert because prior persistence failed');
  const persistedRecord = await store.get('alerts', pm.id);
  assert.deepEqual(persistedRecord.ids, ['mem_in'], 'Alert state now persisted after retry');
});

test('inactivityAlerts: audit failure after successful persistence preserves alert state and prevents duplicate alerts', async () => {
  const { monitoring, state, store, audit, sentMessages } = setupMonitoringEnv();

  const pm = await state.createPm({ name: 'Ananya Roy', discordUserId: 'ananya_user' });
  await state.saveMember('mem_in', {
    id: 'mem_in',
    pmId: pm.id,
    status: 'approved',
    github: { username: 'in_dev' },
    approvedAt: Date.now() - 20 * DAY,
  });

  const snaps = [{ pmId: pm.id, ok: true, commits: [] }];
  const controlKey = KEYS.pmControl(pm.id);

  // Make audit.log reject after store.set has already succeeded
  audit.log = async () => {
    throw new Error('Audit sink unavailable / write failure');
  };

  // Run monitoring: channel.send and store.set succeed, audit.log rejects.
  // Must handle gracefully without crashing the loop.
  await monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 });

  // 1. Discord message was sent
  assert.equal(sentMessages.get(controlKey)?.length, 1, 'Discord message was sent');

  // 2. Alert state was successfully persisted before audit failed
  const alertRecord = await store.get('alerts', pm.id);
  assert.ok(alertRecord, 'Alert record was persisted before audit failed');
  assert.deepEqual(alertRecord.ids, ['mem_in'], 'Persisted record contains inactive member IDs');

  // 3. Subsequent run within cooldown does NOT send a duplicate
  await monitoring.inactivityAlerts(snaps, new Map(), { inactivityDays: 7 });
  assert.equal(sentMessages.get(controlKey)?.length, 1, 'No duplicate alert sent on subsequent run');
});

// ==============================================================================
// 3. GITHUB LINKING INTERACTION TESTS (/ipdc link-github)
// ==============================================================================

function setupSlashCommandEnv() {
  const store = new MemoryStore();
  const state = new State(store);
  const audit = new Audit(store);
  const router = new Router();

  let verifyUserImpl = async (username) => ({ login: username, id: 12345 });

  const ctx = {
    store,
    state,
    audit,
    github: {
      verifyUser: async (u) => verifyUserImpl(u),
    },
    auth: {
      can: async () => true,
    },
    reconciler: {
      run: async () => ({ skipped: false, reused: 0, adopted: 0, created: 0, repaired: 0, errors: [] }),
    },
  };

  registerGithub(router, ctx);

  const makeSlashInteraction = (userId, subcommand, options = {}) => {
    const replies = [];
    return {
      replies,
      commandName: 'ipdc',
      isChatInputCommand: () => true,
      isButton: () => false,
      isAnySelectMenu: () => false,
      isModalSubmit: () => false,
      user: { id: userId, tag: `${userId}#0001` },
      member: { id: userId, roleIds: [] },
      replied: false,
      deferred: false,
      deferReply: async function () { this.deferred = true; },
      editReply: async function (p) { replies.push(p); this.replied = true; },
      reply: async function (p) { replies.push(p); this.replied = true; },
      followUp: async function (p) { replies.push(p); },
      options: {
        getSubcommand: () => subcommand,
        getString: (name) => options[name],
      },
    };
  };

  return { store, state, audit, router, ctx, makeSlashInteraction, setVerifyUser: (fn) => { verifyUserImpl = fn; } };
}

test('/ipdc link-github: successfully links valid verified profile to approved member', async () => {
  const { state, router, audit, makeSlashInteraction } = setupSlashCommandEnv();

  // Create approved member
  await state.saveMember('user_100', { id: 'user_100', status: 'approved' });

  const inter = makeSlashInteraction('user_100', 'link-github', { url: 'https://github.com/octocat' });
  await router.dispatch(inter);

  assert.equal(inter.deferred, true);
  assert.equal(inter.replies.length, 1);
  const replyEmb = inter.replies[0].embeds[0];
  assert.match(replyEmb.data.description, /Linked to GitHub user \*\*octocat\*\*/);

  // Check state mapping
  const owner = await state.githubOwner('octocat');
  assert.equal(owner?.userId, 'user_100');

  const member = await state.getMember('user_100');
  assert.equal(member.github?.username, 'octocat');

  // Check audit log
  const auditLogs = await audit.store.list('audit');
  const linkAudit = auditLogs.find((a) => a.action === 'github.linked');
  assert.ok(linkAudit);
  assert.equal(linkAudit.actorId, 'user_100');
  assert.equal(linkAudit.details.username, 'octocat');
});

test('/ipdc link-github: rejects unapproved member', async () => {
  const { state, router, makeSlashInteraction } = setupSlashCommandEnv();

  // Member not approved (pending onboarding)
  await state.saveMember('user_unapproved', { id: 'user_unapproved', status: 'pending' });

  const inter = makeSlashInteraction('user_unapproved', 'link-github', { url: 'https://github.com/octocat' });
  await router.dispatch(inter);

  const replyEmb = inter.replies[0].embeds[0];
  assert.match(replyEmb.data.description, /Only approved members can update their GitHub link/);

  assert.equal(await state.githubOwner('octocat'), null);
});

test('/ipdc link-github: rejects invalid URL or malformed profile URL', async () => {
  const { state, router, makeSlashInteraction } = setupSlashCommandEnv();
  await state.saveMember('user_101', { id: 'user_101', status: 'approved' });

  // Not a GitHub URL
  const inter1 = makeSlashInteraction('user_101', 'link-github', { url: 'https://gitlab.com/octocat' });
  await router.dispatch(inter1);
  assert.match(inter1.replies[0].embeds[0].data.description, /Enter a profile URL like/);

  // Repository URL instead of profile URL
  const inter2 = makeSlashInteraction('user_101', 'link-github', { url: 'https://github.com/octocat/repo' });
  await router.dispatch(inter2);
  assert.match(inter2.replies[0].embeds[0].data.description, /Enter a profile URL like/);

  assert.equal(await state.githubOwner('octocat'), null);
});

test('/ipdc link-github: rejects unverified profile when GitHub API returns 404 or fails', async () => {
  const { state, router, makeSlashInteraction, setVerifyUser } = setupSlashCommandEnv();
  await state.saveMember('user_102', { id: 'user_102', status: 'approved' });

  // Simulate user not found on GitHub
  setVerifyUser(async () => null);

  const inter = makeSlashInteraction('user_102', 'link-github', { url: 'https://github.com/nonexistent-user' });
  await router.dispatch(inter);

  assert.match(inter.replies[0].embeds[0].data.description, /That GitHub profile could not be verified/);
  assert.equal(await state.githubOwner('nonexistent-user'), null);
});

test('/ipdc link-github: rejects duplicate profile already linked to another member', async () => {
  const { state, router, makeSlashInteraction } = setupSlashCommandEnv();

  await state.saveMember('user_alice', { id: 'user_alice', status: 'approved' });
  await state.saveMember('user_bob', { id: 'user_bob', status: 'approved' });

  // Alice links 'octocat' first
  await state.linkGithub('user_alice', 'octocat');

  // Bob attempts to link same 'octocat'
  const interBob = makeSlashInteraction('user_bob', 'link-github', { url: 'https://github.com/octocat' });
  await router.dispatch(interBob);

  assert.match(interBob.replies[0].embeds[0].data.description, /already linked to another member/);

  // Ownership remains with Alice
  const owner = await state.githubOwner('octocat');
  assert.equal(owner?.userId, 'user_alice');
});

test('GitHubClient: ERR_OSSL_UNSUPPORTED breaks immediately without retrying', async () => {
  const client = new GitHubClient({ enabled: false });
  let calls = 0;
  const err = new Error('error:03000086:digital envelope routines::unsupported');
  err.code = 'ERR_OSSL_UNSUPPORTED';

  const t0 = Date.now();
  await assert.rejects(
    async () => {
      await client._call(async () => {
        calls++;
        throw err;
      }, { attempts: 3 });
    },
    (e) => e.code === 'ERR_OSSL_UNSUPPORTED'
  );

  assert.equal(calls, 1, 'ERR_OSSL_UNSUPPORTED must fail on attempt 0 without retrying');
  assert.ok(Date.now() - t0 < 200, 'ERR_OSSL_UNSUPPORTED broke immediately without sleeping');
});

test('GitHubClient: transient network errors without HTTP status retry with backoff', async () => {
  const client = new GitHubClient({ enabled: false });
  let calls = 0;

  // Transient network error (no e.status, but has e.code)
  const result = await client._call(async () => {
    calls++;
    if (calls < 2) {
      const err = new Error('read ECONNRESET');
      err.code = 'ECONNRESET';
      throw err;
    }
    return { recovered: true };
  }, { attempts: 2 });

  assert.equal(calls, 2, 'Retried transient network error');
  assert.deepEqual(result, { recovered: true });

  // Transient error with e.status >= 500, ETIMEDOUT, or AbortError
  let timeoutCalls = 0;
  const timeoutResult = await client._call(async () => {
    timeoutCalls++;
    if (timeoutCalls === 1) {
      const err = new Error('connect ETIMEDOUT');
      err.code = 'ETIMEDOUT';
      throw err;
    }
    return { timeoutRecovered: true };
  }, { attempts: 2 });

  assert.equal(timeoutCalls, 2, 'Retried ETIMEDOUT error');
  assert.deepEqual(timeoutResult, { timeoutRecovered: true });
});

test('GitHubClient: rate-limit responses (403/429 with retry-after) are preserved and retried', async () => {
  const client = new GitHubClient({ enabled: false });

  // 429 Too Many Requests with retry-after
  let calls429 = 0;
  const res429 = await client._call(async () => {
    calls429++;
    if (calls429 === 1) {
      const err = new Error('API rate limit exceeded');
      err.status = 429;
      err.response = { headers: { 'retry-after': '0.001' } };
      throw err;
    }
    return { ok429: true };
  }, { attempts: 3 });

  assert.equal(calls429, 2, 'Retried 429 rate limit');
  assert.deepEqual(res429, { ok429: true });

  // 403 Forbidden with rate limit message
  let calls403 = 0;
  const res403 = await client._call(async () => {
    calls403++;
    if (calls403 === 1) {
      const err = new Error('rate limit reached');
      err.status = 403;
      err.response = { headers: { 'retry-after': '0.001' } };
      throw err;
    }
    return { ok403: true };
  }, { attempts: 3 });

  assert.equal(calls403, 2, 'Retried 403 rate limit');
  assert.deepEqual(res403, { ok403: true });
});

test('GitHubClient: verifyUser aborts immediately on ERR_OSSL_UNSUPPORTED without wasting retry attempts', async () => {
  const client = new GitHubClient({ enabled: false });
  let calls = 0;

  client.octokit.users = {
    getByUsername: async () => {
      calls++;
      const err = new Error('unsupported algorithm');
      err.code = 'ERR_OSSL_UNSUPPORTED';
      throw err;
    },
  };

  const t0 = Date.now();
  await assert.rejects(
    async () => {
      await client.verifyUser('some-user');
    },
    (e) => e.code === 'ERR_OSSL_UNSUPPORTED'
  );

  assert.equal(calls, 1, 'verifyUser made exactly 1 attempt and failed immediately');
  assert.ok(Date.now() - t0 < 200, 'verifyUser threw without sleep delay');
});

test('Activity.summarize: handles server-wide summary payload without branches property', async () => {
  const snaps = [
    {
      ok: true,
      pmId: 'pm1',
      pmName: 'Team 1',
      commits: [
        { sha: 'c1', message: 'feat: add login', date: new Date().toISOString(), authorLogin: 'dev1', userId: 'u1', branches: ['main'] },
      ],
      pulls: [
        { state: 'open', updatedAt: new Date().toISOString(), userId: 'u1' },
      ],
      branches: [{ name: 'main' }],
    },
    {
      ok: true,
      pmId: 'pm2',
      pmName: 'Team 2',
      commits: [
        { sha: 'c2', message: 'fix: typo', date: new Date(Date.now() - 2 * 86400000).toISOString(), authorLogin: 'dev2', userId: 'u2', branches: ['dev'] },
      ],
      pulls: [
        { state: 'merged', updatedAt: new Date().toISOString(), userId: 'u2' },
      ],
      branches: [{ name: 'dev' }],
    },
  ];

  // Exact payload constructed in Monitoring.publish (src/github/monitoring.js:178)
  const serverPayload = {
    ok: true,
    repo: 'all PM repositories',
    commits: snaps.flatMap((d) => (d.ok ? d.commits : [])),
    pulls: snaps.flatMap((d) => (d.ok ? d.pulls : [])),
  };

  // Must not throw TypeError (Cannot read properties of undefined reading 'length')
  const summary = Activity.summarize(serverPayload);

  assert.equal(summary.ok, true);
  assert.equal(summary.branches, 0, 'reports zero branches when branches property is missing');
  assert.equal(summary.commitsAll, 2);
  assert.equal(summary.commits7, 2);
  assert.equal(summary.prsOpen, 1);
  assert.equal(summary.prsMerged7, 1);
  assert.equal(summary.activeBranches7, 2, 'activeBranches7 correctly computes active branches from commits');

  // Verify that Monitoring.aiLine succeeds with this server-wide payload
  const { monitoring, ctx } = setupMonitoringEnv();
  ctx.ai = {
    summarizeActivity: async ({ repo, commits }) => ({
      text: `Consolidated ${commits} commits across ${repo}.`,
      provider: 'groq',
    }),
  };

  const line = await monitoring.aiLine('server', serverPayload);
  assert.equal(line, 'Consolidated 2 commits across all PM repositories.');
});

test('monitoring: loadCalendars retrieves individual profile contributions independently of PM repo', async () => {
  const { monitoring, ctx } = setupMonitoringEnv();

  const members = [
    { id: 'm1', pmId: 'pm_alpha', status: 'approved', github: { username: 'alice_dev' } },
    { id: 'm2', pmId: 'pm_beta', status: 'approved', github: { username: 'bob_coder' } },
    { id: 'm3', pmId: 'pm_alpha', status: 'approved', github: null },
  ];

  const fetchedUsers = [];
  ctx.github = {
    enabled: true,
    contributionCalendar: async (username, from, to) => {
      fetchedUsers.push(username);
      if (username === 'alice_dev') {
        return {
          total: 120,
          days: [
            { date: '2026-11-20', count: 5 },
            { date: '2026-11-21', count: 10 },
          ],
        };
      }
      if (username === 'bob_coder') {
        return {
          total: 45,
          days: [
            { date: '2026-11-20', count: 3 },
          ],
        };
      }
      throw new Error('user not found');
    },
  };

  // Provide empty snapshots — proving individual heatmaps do not depend on PM configured repository
  const cals = await monitoring.loadCalendars(members, 20, []);

  assert.deepEqual(fetchedUsers.sort(), ['alice_dev', 'bob_coder']);
  assert.equal(cals.has('m3'), false, 'member without github username is omitted');

  const cal1 = cals.get('m1');
  assert.equal(cal1.username, 'alice_dev');
  assert.equal(cal1.source, 'github');
  assert.equal(cal1.total, 120);
  assert.equal(cal1.counts.get('2026-11-20'), 5);
  assert.equal(cal1.counts.get('2026-11-21'), 10);

  const cal2 = cals.get('m2');
  assert.equal(cal2.username, 'bob_coder');
  assert.equal(cal2.source, 'github');
  assert.equal(cal2.total, 45);
  assert.equal(cal2.counts.get('2026-11-20'), 3);
  assert.equal(cal2.counts.has('2026-11-21'), false, 'does not leak or mirror other member counts');
});

test('monitoring: heatmapPayload preserves individual member identities and sub-handles', async () => {
  const { monitoring, state } = setupMonitoringEnv();
  await state.saveSettings({ maxHeatmapMembersInline: 5, heatmapWeeks: 20 });

  const members = [
    { id: 'u1', github: { username: 'alice_gh' }, status: 'approved' },
    { id: 'u2', github: { username: 'bob_gh' }, status: 'approved' },
  ];
  const cals = new Map([
    ['u1', { username: 'alice_gh', source: 'github', total: 50, counts: new Map([['2026-11-20', 50]]) }],
    ['u2', { username: 'bob_gh', source: 'github', total: 20, counts: new Map([['2026-11-20', 20]]) }],
  ]);

  const payload = await monitoring.heatmapPayload(cals, members);
  assert.equal(payload.embeds.length, 1);
  assert.equal(payload.files.length, 1);
  assert.equal(payload.embeds[0].data.title, 'GITHUB CONTRIBUTION HEATMAPS');
  assert.match(payload.embeds[0].data.description, /2 registered members/);
});

test('monitoring: leaderboardPayload displays PM/team identity and individual team members', () => {
  const { monitoring } = setupMonitoringEnv();

  const pms = [
    { id: 'pm_1', name: 'Alpha Tech', discordUserId: 'pm_user_1', repo: { owner: 'org', name: 'alpha-repo' } },
    { id: 'pm_2', name: 'Beta Innovators', discordUserId: 'pm_user_2', repo: null },
  ];

  const members = [
    { id: 'u1', pmId: 'pm_1', github: { username: 'alice' } },
    { id: 'u2', pmId: 'pm_1', github: { username: 'bob' } },
    { id: 'u3', pmId: 'pm_2', github: { username: 'charlie' } },
  ];

  const names = new Map([
    ['u1', 'Alice'],
    ['u2', 'Bob'],
    ['u3', 'Charlie'],
  ]);

  const today = dayKeyIST(new Date());
  const snaps = [
    {
      pmId: 'pm_1',
      ok: true,
      commits: [
        { userId: 'u1', date: new Date().toISOString() },
        { userId: 'u1', date: new Date().toISOString() },
        { userId: 'u2', date: new Date().toISOString() },
      ],
    },
    {
      pmId: 'pm_2',
      ok: false,
      error: 'repository not set',
      commits: [],
    },
  ];

  const payload = monitoring.leaderboardPayload(new Map(), members, names, 30, { pms, snaps });
  assert.equal(payload.embeds.length, 1);
  const emb = payload.embeds[0];
  assert.equal(emb.data.title, 'TEAM CONTRIBUTION LEADERBOARD — LAST 30 DAYS');
  assert.equal(emb.data.fields.length, 2);

  // Field 1: Team Alpha Tech with PM identity, repo link, and ranked members
  const field1 = emb.data.fields[0];
  assert.match(field1.name, /Team Alpha Tech/);
  assert.match(field1.name, /PM: <@pm_user_1>/);
  assert.match(field1.value, /org\/alpha-repo/);
  assert.match(field1.value, /\*\*1\.\*\* Alice \(<@u1>\) — 2 commits/);
  assert.match(field1.value, /\*\*2\.\*\* Bob \(<@u2>\) — 1 commit/);

  // Field 2: Team Beta Innovators without repo
  const field2 = emb.data.fields[1];
  assert.match(field2.name, /Team Beta Innovators/);
  assert.match(field2.value, /Repository not configured/);
});

test('GitHubClient: contributionCalendar falls back to public profile scraping on GraphQL failure', async () => {
  const client = new GitHubClient({ enabled: true, token: 'fake_token' });

  // Stub GraphQL to simulate permission rejection or unsupported auth
  client.octokit.graphql = async () => {
    const err = new Error('Resource not accessible by integration');
    err.status = 403;
    throw err;
  };

  // Mock global fetch for the public contributions endpoint
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.includes('github.com/users/test_user/contributions')) {
      const mockHtml = `
        <div id="user-profile-frame">
          <table class="ContributionCalendar-grid">
            <tr>
              <td id="day-0-1" data-date="2026-11-28" data-level="1"></td>
              <tool-tip for="day-0-1">4 contributions on November 28th.</tool-tip>
              <td id="day-0-2" data-date="2026-11-29" data-level="2"></td>
              <tool-tip for="day-0-2">12 contributions on November 29th.</tool-tip>
            </tr>
          </table>
        </div>
      `;
      return {
        ok: true,
        status: 200,
        text: async () => mockHtml,
      };
    }
    return originalFetch(url);
  };

  try {
    const res = await client.contributionCalendar('test_user', '2026-11-01T00:00:00.000Z', '2026-11-30T23:59:59.000Z');
    assert.equal(res.total, 16);
    assert.equal(res.days.length, 2);
    assert.equal(res.days[0].date, '2026-11-28');
    assert.equal(res.days[0].count, 4);
    assert.equal(res.days[1].date, '2026-11-29');
    assert.equal(res.days[1].count, 12);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GitHubClient: contributionCalendar parser tooltip validation and data-level checks', async () => {
  const originalFetch = globalThis.fetch;

  function createTestClient(mockHtml) {
    const client = new GitHubClient({ enabled: true, token: 'fake_token' });
    client.octokit.graphql = async () => {
      const err = new Error('GraphQL unavailable');
      err.status = 403;
      throw err;
    };
    globalThis.fetch = async (url) => {
      if (url.includes('/contributions')) {
        return { ok: true, status: 200, text: async () => mockHtml };
      }
      return originalFetch(url);
    };
    return client;
  }

  try {
    // 1. Positive-level day with a valid tooltip
    const validHtml = `
      <table>
        <tr>
          <td id="day-1" data-date="2026-11-25" data-level="2"></td>
          <tool-tip for="day-1">7 contributions on November 25th.</tool-tip>
        </tr>
      </table>
    `;
    const c1 = createTestClient(validHtml);
    const r1 = await c1.contributionCalendar('u_valid', '2026-11-01', '2026-11-30');
    assert.equal(r1.total, 7);
    assert.equal(r1.days[0].count, 7);

    // 2. Positive-level day with a missing tooltip (must throw Error)
    const missingTipHtml = `
      <table>
        <tr>
          <td id="day-2" data-date="2026-11-26" data-level="1"></td>
        </tr>
      </table>
    `;
    const c2 = createTestClient(missingTipHtml);
    await assert.rejects(
      () => c2.contributionCalendar('u_missing_tip', '2026-11-01', '2026-11-30'),
      /Inconsistent contribution calendar: day 2026-11-26 .* has data-level 1 but missing or unparseable tooltip/
    );

    // 3. Positive-level day with malformed tooltip text (must throw Error)
    const malformedTipHtml = `
      <table>
        <tr>
          <td id="day-3" data-date="2026-11-27" data-level="3"></td>
          <tool-tip for="day-3">Some random unparseable description</tool-tip>
        </tr>
      </table>
    `;
    const c3 = createTestClient(malformedTipHtml);
    await assert.rejects(
      () => c3.contributionCalendar('u_malformed_tip', '2026-11-01', '2026-11-30'),
      /Inconsistent contribution calendar: day 2026-11-27 .* has data-level 3 but missing or unparseable tooltip/
    );

    // 4. Zero-level day with a missing tooltip (may safely remain at 0)
    const zeroMissingTipHtml = `
      <table>
        <tr>
          <td id="day-4" data-date="2026-11-28" data-level="0"></td>
        </tr>
      </table>
    `;
    const c4 = createTestClient(zeroMissingTipHtml);
    const r4 = await c4.contributionCalendar('u_zero_missing', '2026-11-01', '2026-11-30');
    assert.equal(r4.total, 0);
    assert.equal(r4.days[0].count, 0);

    // 5. Correct actual counts for multiple contribution days
    const multiHtml = `
      <table>
        <tr>
          <td id="d-1" data-date="2026-11-20" data-level="1"></td>
          <tool-tip for="d-1">1 contribution on November 20th.</tool-tip>
          <td id="d-2" data-date="2026-11-21" data-level="0"></td>
          <tool-tip for="d-2">No contributions on November 21st.</tool-tip>
          <td id="d-3" data-date="2026-11-22" data-level="4"></td>
          <tool-tip for="d-3">25 contributions on November 22nd.</tool-tip>
        </tr>
      </table>
    `;
    const c5 = createTestClient(multiHtml);
    const r5 = await c5.contributionCalendar('u_multi', '2026-11-01', '2026-11-30');
    assert.equal(r5.total, 26);
    assert.equal(r5.days.length, 3);
    assert.equal(r5.days[0].count, 1);
    assert.equal(r5.days[1].count, 0);
    assert.equal(r5.days[2].count, 25);

    // 6. Missing data-level attribute WITH a valid tooltip -> uses tooltip count
    const missingLevelValidTipHtml = `
      <table>
        <tr>
          <td id="d-6" data-date="2026-11-15"></td>
          <tool-tip for="d-6">8 contributions on November 15th.</tool-tip>
        </tr>
      </table>
    `;
    const c6 = createTestClient(missingLevelValidTipHtml);
    const r6 = await c6.contributionCalendar('u_no_level_valid_tip', '2026-11-01', '2026-11-30');
    assert.equal(r6.total, 8);
    assert.equal(r6.days[0].count, 8);

    // 7. Malformed data-level attribute WITH a valid tooltip -> uses tooltip count
    const malformedLevelValidTipHtml = `
      <table>
        <tr>
          <td id="d-7" data-date="2026-11-16" data-level="unknown"></td>
          <tool-tip for="d-7">14 contributions on November 16th.</tool-tip>
        </tr>
      </table>
    `;
    const c7 = createTestClient(malformedLevelValidTipHtml);
    const r7 = await c7.contributionCalendar('u_bad_level_valid_tip', '2026-11-01', '2026-11-30');
    assert.equal(r7.total, 14);
    assert.equal(r7.days[0].count, 14);

    // 8. Missing data-level attribute AND missing tooltip -> must reject
    const missingLevelMissingTipHtml = `
      <table>
        <tr>
          <td id="d-8" data-date="2026-11-17"></td>
        </tr>
      </table>
    `;
    const c8 = createTestClient(missingLevelMissingTipHtml);
    await assert.rejects(
      () => c8.contributionCalendar('u_no_level_no_tip', '2026-11-01', '2026-11-30'),
      /Inconsistent contribution calendar: day 2026-11-17 .* has missing or invalid tooltip and missing or invalid data-level/
    );

    // 9. Malformed data-level attribute AND missing tooltip -> must reject
    const malformedLevelMissingTipHtml = `
      <table>
        <tr>
          <td id="d-9" data-date="2026-11-18" data-level="not-a-number"></td>
        </tr>
      </table>
    `;
    const c9 = createTestClient(malformedLevelMissingTipHtml);
    await assert.rejects(
      () => c9.contributionCalendar('u_bad_level_no_tip', '2026-11-01', '2026-11-30'),
      /Inconsistent contribution calendar: day 2026-11-18 .* has missing or invalid tooltip and missing or invalid data-level/
    );

    // 10. Malformed data-level attribute AND malformed tooltip -> must reject
    const malformedLevelMalformedTipHtml = `
      <table>
        <tr>
          <td id="d-10" data-date="2026-11-19" data-level="invalid"></td>
          <tool-tip for="d-10">Unparseable text</tool-tip>
        </tr>
      </table>
    `;
    const c10 = createTestClient(malformedLevelMalformedTipHtml);
    await assert.rejects(
      () => c10.contributionCalendar('u_bad_level_bad_tip', '2026-11-01', '2026-11-30'),
      /Inconsistent contribution calendar: day 2026-11-19 .* has missing or invalid tooltip and missing or invalid data-level/
    );

    // 11. data-level > 0 with valid "No contributions" tooltip -> must reject
    const levelPositiveZeroTipHtml = `
      <table>
        <tr>
          <td id="d-11" data-date="2026-11-10" data-level="2"></td>
          <tool-tip for="d-11">No contributions on November 10th.</tool-tip>
        </tr>
      </table>
    `;
    const c11 = createTestClient(levelPositiveZeroTipHtml);
    await assert.rejects(
      () => c11.contributionCalendar('u_pos_level_zero_tip', '2026-11-01', '2026-11-30'),
      /Inconsistent contribution calendar: day 2026-11-10 .* has data-level 2 but tooltip reports zero contributions/
    );

    // 12. data-level === 0 with valid "No contributions" tooltip -> accepted as zero
    const levelZeroZeroTipHtml = `
      <table>
        <tr>
          <td id="d-12" data-date="2026-11-11" data-level="0"></td>
          <tool-tip for="d-12">No contributions on November 11th.</tool-tip>
        </tr>
      </table>
    `;
    const c12 = createTestClient(levelZeroZeroTipHtml);
    const r12 = await c12.contributionCalendar('u_zero_level_zero_tip', '2026-11-01', '2026-11-30');
    assert.equal(r12.total, 0);
    assert.equal(r12.days[0].count, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ==============================================================================
// 5. MONTHLY INDIVIDUAL GITHUB CONTRIBUTION HEATMAPS TESTS
// ==============================================================================

test('monthGridDays: builds exact Sun-Sat calendar month grids for 28-, 29-, 30-, and 31-day months', () => {
  // November 2026: 30 days, Nov 1 2026 is Sunday (dow=0)
  const nov26 = monthGridDays('2026-11');
  const novDates = nov26.days.filter(Boolean);
  assert.equal(novDates.length, 30);
  assert.equal(novDates[0], '2026-11-01');
  assert.equal(novDates[novDates.length - 1], '2026-11-30');
  assert.equal(nov26.firstDow, 0);
  assert.equal(nov26.days[0], '2026-11-01');
  assert.equal(nov26.days.length % 7, 0);

  // December 2026: 31 days, Dec 1 2026 is Tuesday (dow=2)
  const dec26 = monthGridDays('2026-12');
  const decDates = dec26.days.filter(Boolean);
  assert.equal(decDates.length, 31);
  assert.equal(decDates[0], '2026-12-01');
  assert.equal(decDates[decDates.length - 1], '2026-12-31');
  assert.equal(dec26.firstDow, 2);
  assert.equal(dec26.days[0], null);
  assert.equal(dec26.days[1], null);
  assert.equal(dec26.days[2], '2026-12-01');
  assert.equal(dec26.days.length % 7, 0);

  // February 2027: non-leap year -> 28 days, Feb 1 2027 is Monday (dow=1)
  const feb27 = monthGridDays('2027-02');
  const feb27Dates = feb27.days.filter(Boolean);
  assert.equal(feb27Dates.length, 28);
  assert.equal(feb27Dates[0], '2027-02-01');
  assert.equal(feb27Dates[feb27Dates.length - 1], '2027-02-28');
  assert.equal(feb27.firstDow, 1);
  assert.equal(feb27.days[1], '2027-02-01');

  // February 2028: leap year -> 29 days, Feb 1 2028 is Tuesday (dow=2)
  const feb28 = monthGridDays('2028-02');
  const feb28Dates = feb28.days.filter(Boolean);
  assert.equal(feb28Dates.length, 29);
  assert.equal(feb28Dates[0], '2028-02-01');
  assert.equal(feb28Dates[feb28Dates.length - 1], '2028-02-29');
  assert.equal(feb28.firstDow, 2);
  assert.equal(feb28.days[2], '2028-02-01');
});

test('renderHeatmaps: renders valid monthly PNG with exact month counts (ignoring outside-month dates)', () => {
  // Pass counts including dates outside 2026-11 to verify monthly renderer sums only November 2026 days
  const counts = new Map([
    ['2026-10-31', 100],
    ['2026-11-01', 4],
    ['2026-11-15', 7],
    ['2026-11-30', 3],
    ['2026-12-01', 50],
  ]);
  const png = renderHeatmaps([{ label: 'Alice', sub: 'github.com/alice_gh', counts }], { month: '2026-11' });
  assert.equal(png.subarray(0, 4).toString('hex'), '89504e47');
  assert.ok(png.length > 1000);
});

test('GitHubClient.contributionCalendar: sends explicit from/to params, isolates cache, blocks cross-year, and works without credentials', async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls = [];

  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    const u = new URL(String(url));
    const fromP = u.searchParams.get('from');
    const toP = u.searchParams.get('to');

    if (url.includes('/users/alice_pub/contributions')) {
      const mockHtml = `
        <table>
          <tr>
            <td id="d1" data-date="2026-11-05" data-level="1"></td>
            <tool-tip for="d1">3 contributions on November 5th.</tool-tip>
            <td id="d2" data-date="2026-11-20" data-level="2"></td>
            <tool-tip for="d2">9 contributions on November 20th.</tool-tip>
            <td id="d3" data-date="2026-12-01" data-level="1"></td>
            <tool-tip for="d3">2 contributions on December 1st.</tool-tip>
          </tr>
        </table>
      `;
      return { ok: true, status: 200, text: async () => mockHtml };
    }
    return { ok: false, status: 404, text: async () => `${fromP}..${toP}` };
  };

  try {
    // Unauthenticated client (enabled: false, no GraphQL credentials)
    const pubClient = new GitHubClient({ enabled: false });
    const nov = await pubClient.contributionCalendar('alice_pub', '2026-11-01T00:00:00Z', '2026-11-30T23:59:59Z');
    assert.equal(nov.total, 12);
    assert.deepEqual(nov.days, [
      { date: '2026-11-05', count: 3 },
      { date: '2026-11-20', count: 9 },
    ]);

    // Different `to` date for same username/from must NOT hit November's cache
    const dec = await pubClient.contributionCalendar('alice_pub', '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z');
    assert.equal(dec.total, 2);
    assert.deepEqual(dec.days, [{ date: '2026-12-01', count: 2 }]);

    // Verify explicit query parameters were sent
    assert.equal(requestedUrls.length, 2);
    assert.match(requestedUrls[0], /\?from=2026-11-01&to=2026-11-30$/);
    assert.match(requestedUrls[1], /\?from=2026-12-01&to=2026-12-31$/);

    // Different `to` with same `from` also isolates cache
    const novPartial = await pubClient.contributionCalendar('alice_pub', '2026-11-01T00:00:00Z', '2026-11-10T23:59:59Z');
    assert.equal(novPartial.total, 3);
    assert.equal(requestedUrls.length, 3);
    assert.match(requestedUrls[2], /\?from=2026-11-01&to=2026-11-10$/);

    // Cross-year request must be rejected cleanly before network
    await assert.rejects(
      () => pubClient.contributionCalendar('alice_pub', '2026-11-01', '2027-01-31'),
      /Cross-year contribution calendar queries are not supported/
    );
    assert.equal(requestedUrls.length, 3, 'cross-year rejection does not perform network fetch');

    // GraphQL preferred when enabled and succeeding
    const gqlClient = new GitHubClient({ enabled: true, token: 'tok' });
    let gqlCalled = 0;
    gqlClient.octokit.graphql = async () => {
      gqlCalled++;
      return {
        user: {
          contributionsCollection: {
            contributionCalendar: {
              totalContributions: 15,
              weeks: [{ contributionDays: [{ date: '2026-11-02', contributionCount: 15 }] }],
            },
          },
        },
      };
    };
    const gqlRes = await gqlClient.contributionCalendar('alice_pub', '2026-11-01', '2026-11-30');
    assert.equal(gqlCalled, 1);
    assert.equal(gqlRes.total, 15);
    assert.equal(requestedUrls.length, 3, 'HTML fallback not called when GraphQL succeeds');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Monitoring: monthly persistence backfills Nov 2026, preserves completed months, and preserves valid data on failed fetch', async () => {
  const { monitoring, ctx, store, state } = setupMonitoringEnv();

  // Approve 2 members (one has a PM with NO repository configured; both must still get heatmaps)
  const pm = await state.createPm({ name: 'NoRepo PM', discordUserId: 'pm_norepo' });
  await state.saveMember('u1', { id: 'u1', pmId: pm.id, status: 'approved', github: { username: 'alice_gh' } });
  await state.saveMember('u2', { id: 'u2', pmId: null, status: 'approved', github: { username: 'bob_gh' } });

  const calls = [];
  let failU2Dec = false;

  ctx.github = {
    enabled: false, // Prove monthly heatmaps work even without GitHub App/token credentials
    contributionCalendar: async (username, from) => {
      const mKey = from.slice(0, 7);
      calls.push(`${username}:${mKey}`);
      if (username === 'alice_gh' && mKey === '2026-11') {
        return { total: 11, days: [{ date: '2026-11-10', count: 5 }, { date: '2026-11-25', count: 6 }] };
      }
      if (username === 'bob_gh' && mKey === '2026-11') {
        return { total: 4, days: [{ date: '2026-11-12', count: 4 }] };
      }
      if (username === 'alice_gh' && mKey === '2026-12') {
        return { total: 7, days: [{ date: '2026-12-01', count: 7 }] };
      }
      if (username === 'bob_gh' && mKey === '2026-12') {
        if (failU2Dec) throw new Error('GitHub 503 temporary failure');
        return { total: 3, days: [{ date: '2026-12-01', count: 3 }] };
      }
      throw new Error(`unexpected lookup ${username}:${mKey}`);
    },
  };

  const dec1 = new Date('2026-12-01T15:30:00Z'); // Dec 1 21:00 IST
  const members = (await state.members()).filter((m) => m.github?.username && m.status === 'approved');
  const run1 = await monitoring.syncMonthlyCalendars(members, { now: dec1, startMonth: '2026-11' });

  assert.deepEqual(run1.map((x) => x.month), ['2026-11', '2026-12']);
  assert.equal(run1[0].completed, true, '2026-11 finalized once all members succeeded');
  assert.equal(run1[1].completed, false, '2026-12 remains active current month');

  // Verify Firestore persistence
  const novSaved = await store.get('stats', 'heatmap:2026-11');
  assert.equal(novSaved.completed, true);
  assert.equal(novSaved.members.u1.total, 11);
  assert.equal(novSaved.members.u2.total, 4);

  const decSaved = await store.get('stats', 'heatmap:2026-12');
  assert.equal(decSaved.completed, false);
  assert.equal(decSaved.members.u1.total, 7);
  assert.equal(decSaved.members.u2.total, 3);

  // Run 2 on Dec 2 with bob_gh failing:
  // - 2026-11 must NOT be fetched again!
  // - bob_gh's valid 2026-12 count (3) must be preserved instead of replaced by 0 or repo commits!
  calls.length = 0;
  failU2Dec = true;
  const dec2 = new Date('2026-12-02T15:30:00Z');
  const run2 = await monitoring.syncMonthlyCalendars(members, { now: dec2, startMonth: '2026-11' });

  assert.equal(calls.some((c) => c.endsWith(':2026-11')), false, 'completed 2026-11 never re-fetched');
  assert.deepEqual(calls.sort(), ['alice_gh:2026-12', 'bob_gh:2026-12']);
  assert.equal(run2[0].cals.get('u1').total, 11);
  assert.equal(run2[1].cals.get('u2').total, 3, 'preserved previous valid count on failed fetch');
  assert.equal(run2[1].cals.get('u2').source, 'github');
});

test('Monitoring: publishes chronological monthly messages, handles >12 members, preserves completed months, and avoids duplicates after restart', async () => {
  const store = new MemoryStore();
  const state = new State(store);
  const audit = new Audit(store);

  // Mock Discord channel & messages with persistent in-memory Discord history
  const channelMessages = new Map();
  let nextMsgId = 1;
  const sendCalls = [];
  const editCalls = [];

  const mockChannel = {
    id: 'ch_heatmaps_id',
    send: async (payload) => {
      const id = `msg_${nextMsgId++}`;
      const record = { id, author: { id: 'bot_user' }, embeds: payload.embeds || [], files: payload.files || [], components: payload.components || [] };
      channelMessages.set(id, { ...record, edit: async (p) => { editCalls.push({ id, payload: p }); Object.assign(record, p); return record; } });
      sendCalls.push({ id, payload });
      return channelMessages.get(id);
    },
    messages: {
      fetch: async (arg) => {
        if (typeof arg === 'string') {
          const found = channelMessages.get(arg);
          if (!found) { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
          return found;
        }
        // Collection-like response with `.find`
        const arr = [...channelMessages.values()].reverse();
        return { find: (pred) => arr.find(pred) };
      },
    },
  };

  const mockGuild = {
    channels: { fetch: async (id) => (id === 'ch_heatmaps_id' ? mockChannel : null) },
    members: { cache: new Map(), fetch: async () => {} },
  };
  const mockClient = { user: { id: 'bot_user' }, guilds: { cache: { get: () => mockGuild } } };
  const mockReconciler = {
    getObjectId: async (key) => (key === 'ch:github-contributions' ? 'ch_heatmaps_id' : null),
  };

  // Seed 14 linked approved members (> default 12 inline limit) so we prove none are silently omitted
  for (let i = 1; i <= 14; i++) {
    const uid = `m_${String(i).padStart(2, '0')}`;
    mockGuild.members.cache.set(uid, { displayName: `Member ${i}` });
    await state.saveMember(uid, { id: uid, pmId: null, status: 'approved', github: { username: `dev_${i}` } });
  }

  await state.saveSettings({ maxHeatmapMembersInline: 12 });

  const githubMock = {
    enabled: false,
    contributionCalendar: async (username, from) => {
      const mKey = from.slice(0, 7);
      const day = mKey === '2026-11' ? '2026-11-15' : '2026-12-01';
      return { total: 5, days: [{ date: day, count: 5 }] };
    },
  };

  const messages = new Messages({ client: mockClient, store, cfg: { discord: { guildId: 'g1' } }, reconciler: mockReconciler });
  const ctx = {
    store,
    state,
    audit,
    client: mockClient,
    messages,
    cfg: { discord: { guildId: 'g1' }, github: { enabled: false } },
    github: githubMock,
    health: { record: () => {}, snapshot: () => 'ok' },
    ai: { summarizeActivity: async () => ({ text: null }) },
    activity: { collectAll: async () => [] },
    reports: { runAll: async () => {} },
  };
  const monitoring = new Monitoring(ctx);

  const dec1 = new Date('2026-12-01T15:30:00Z');
  const members = (await state.members()).filter((m) => m.github?.username && m.status === 'approved');
  const monthly1 = await monitoring.syncMonthlyCalendars(members, { now: dec1, startMonth: '2026-11' });
  await monitoring.publish([], new Map(), { monthlyData: monthly1 });

  // Verify chronological order: overview (dash:heatmap), then 2026-11, then 2026-12
  assert.equal(sendCalls.length, 3);
  assert.equal(sendCalls[0].payload.embeds[0].data.title, 'GITHUB CONTRIBUTION HEATMAPS');
  assert.match(sendCalls[1].payload.embeds[0].data.title, /^NOVEMBER 2026/);
  assert.match(sendCalls[2].payload.embeds[0].data.title, /^DECEMBER 2026/);

  // Verify >12 members (14) created 2 PNG files & 2 embeds in each month's message (no members omitted!)
  assert.equal(sendCalls[1].payload.files.length, 2);
  assert.equal(sendCalls[1].payload.embeds.length, 2);
  assert.match(sendCalls[1].payload.embeds[0].data.description, /Showing members 1–12 of 14/);
  assert.match(sendCalls[1].payload.embeds[1].data.description, /Showing members 13–14 of 14/);

  // Ensure no rolling 20-week label and no disclaimer text anywhere in heatmap embeds
  for (const s of sendCalls) {
    for (const emb of s.payload.embeds) {
      assert.doesNotMatch(JSON.stringify(emb.data), /evidence of GitHub activity|definitive productivity score|Last 20 weeks/i);
    }
  }

  // Verify registry keys persisted
  const regNov = await store.get('registry', 'msg:dash:heatmap:2026-11');
  const regDec = await store.get('registry', 'msg:dash:heatmap:2026-12');
  assert.ok(regNov?.messageId);
  assert.ok(regDec?.messageId);

  // Simulate bot restart with new Monitoring & Messages instances against the same MemoryStore
  const sendCountBeforeRestart = sendCalls.length;
  editCalls.length = 0;

  const messages2 = new Messages({ client: mockClient, store, cfg: { discord: { guildId: 'g1' } }, reconciler: mockReconciler });
  const monitoring2 = new Monitoring({ ...ctx, messages: messages2 });
  const monthly2 = await monitoring2.syncMonthlyCalendars(members, { now: new Date('2026-12-02T15:30:00Z'), startMonth: '2026-11' });
  await monitoring2.publish([], new Map(), { monthlyData: monthly2 });

  // Zero new duplicate messages sent after restart!
  assert.equal(sendCalls.length, sendCountBeforeRestart, 'must not create duplicate monthly messages after restart');
  // Completed month (2026-11) must NOT be edited!
  assert.equal(editCalls.some((e) => e.id === regNov.messageId), false, 'completed 2026-11 message must never be overwritten');

  // Verify gh:browse compatibility using saved stats
  const router = new Router();
  registerGithub(router, { ...ctx, monitoring: monitoring2 });
  const stats = await monitoring2.loadStats();
  assert.equal(stats.month, '2026-12');
  assert.equal(stats.cals.size, 14);
  const browsePayload = await monitoring2.heatmapPayload(stats.cals, members, { page: 0, per: 8, ephemeral: true, month: stats.month });
  assert.match(browsePayload.embeds[0].data.description, /December 2026/);
  assert.match(browsePayload.embeds[0].data.description, /page 1 of 2/);
});

test('Monitoring: November 30 -> December 1 rollover finalizes and edits existing November Discord message once, then freezes on December 2', async () => {
  const store = new MemoryStore();
  const state = new State(store);
  const audit = new Audit(store);

  const channelMessages = new Map();
  let nextMsgId = 1;
  const sendCalls = [];
  const editCalls = [];

  const mockChannel = {
    id: 'ch_heatmaps_id',
    send: async (payload) => {
      const id = `msg_${nextMsgId++}`;
      const record = { id, author: { id: 'bot_user' }, embeds: payload.embeds || [], files: payload.files || [], components: payload.components || [] };
      channelMessages.set(id, { ...record, edit: async (p) => { editCalls.push({ id, payload: p }); Object.assign(record, p); return record; } });
      sendCalls.push({ id, payload });
      return channelMessages.get(id);
    },
    messages: {
      fetch: async (arg) => {
        if (typeof arg === 'string') {
          const found = channelMessages.get(arg);
          if (!found) { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
          return found;
        }
        const arr = [...channelMessages.values()].reverse();
        return { find: (pred) => arr.find(pred) };
      },
    },
  };

  const mockGuild = {
    channels: { fetch: async (id) => (id === 'ch_heatmaps_id' ? mockChannel : null) },
    members: { cache: new Map([['u1', { displayName: 'Alice' }]]), fetch: async () => {} },
  };
  const mockClient = { user: { id: 'bot_user' }, guilds: { cache: { get: () => mockGuild } } };
  const mockReconciler = { getObjectId: async (k) => (k === 'ch:github-contributions' ? 'ch_heatmaps_id' : null) };
  await state.saveMember('u1', { id: 'u1', status: 'approved', github: { username: 'alice_gh' } });

  let phase = 'nov30';
  const fetched = [];
  const messages = new Messages({ client: mockClient, store, cfg: { discord: { guildId: 'g1' } }, reconciler: mockReconciler });
  const monitoring = new Monitoring({
    store, state, audit, client: mockClient, messages,
    cfg: { discord: { guildId: 'g1' }, github: { enabled: false } },
    github: {
      enabled: false,
      contributionCalendar: async (username, from, to) => {
        const mKey = from.slice(0, 7);
        fetched.push(`${phase}:${mKey}`);
        if (mKey === '2026-11') {
          if (phase === 'nov30') return { total: 5, days: [{ date: '2026-11-29', count: 5 }] };
          // Final Dec 1 rollover run picks up late Nov 30 contributions
          return { total: 9, days: [{ date: '2026-11-29', count: 5 }, { date: '2026-11-30', count: 4 }] };
        }
        return { total: 2, days: [{ date: '2026-12-01', count: 2 }] };
      },
    },
    health: { record: () => {}, snapshot: () => 'ok' },
    ai: { summarizeActivity: async () => ({ text: null }) },
    activity: { collectAll: async () => [] },
    reports: { runAll: async () => {} },
  });

  const members = (await state.members()).filter((m) => m.github?.username && m.status === 'approved');

  // Step 1: November 30 run -> active month, creates dash:heatmap:2026-11
  const nov30 = new Date('2026-11-30T15:30:00Z'); // Nov 30 21:00 IST
  const m1 = await monitoring.syncMonthlyCalendars(members, { now: nov30, startMonth: '2026-11' });
  await monitoring.publish([], new Map(), { monthlyData: m1, now: nov30 });

  const regNov = await store.get('registry', 'msg:dash:heatmap:2026-11');
  assert.ok(regNov?.messageId);
  const novStats1 = await store.get('stats', 'heatmap:2026-11');
  assert.equal(novStats1.completed, false);
  assert.equal(novStats1.publishedFinal, false);
  assert.equal(novStats1.members.u1.total, 5);
  assert.equal(sendCalls.length, 2, 'overview + 2026-11 created');

  // Step 2: December 1 rollover -> fetches final Nov data and EDITS existing Nov message
  phase = 'dec1';
  editCalls.length = 0;
  const dec1 = new Date('2026-12-01T15:30:00Z'); // Dec 1 21:00 IST
  const m2 = await monitoring.syncMonthlyCalendars(members, { now: dec1, startMonth: '2026-11' });
  await monitoring.publish([], new Map(), { monthlyData: m2, now: dec1 });

  const novStats2 = await store.get('stats', 'heatmap:2026-11');
  assert.equal(novStats2.completed, true);
  assert.equal(novStats2.publishedFinal, true);
  assert.equal(novStats2.members.u1.total, 9);
  assert.equal(editCalls.some((e) => e.id === regNov.messageId && /Completed month \(preserved\)/.test(e.payload.embeds[0].data.description)), true, 'existing Nov message edited on rollover');
  assert.equal(sendCalls.length, 3, 'only 2026-12 newly sent; 2026-11 edited in place');

  // Step 3: December 2 -> finalized 2026-11 must NOT be fetched or edited again
  phase = 'dec2';
  fetched.length = 0;
  editCalls.length = 0;
  const dec2 = new Date('2026-12-02T15:30:00Z');
  const m3 = await monitoring.syncMonthlyCalendars(members, { now: dec2, startMonth: '2026-11' });
  await monitoring.publish([], new Map(), { monthlyData: m3, now: dec2 });

  assert.equal(fetched.includes('dec2:2026-11'), false, 'completed & published 2026-11 not fetched again');
  assert.equal(editCalls.some((e) => e.id === regNov.messageId), false, 'completed & published 2026-11 not edited again');
  assert.equal(sendCalls.length, 3, 'no duplicate messages created');
});

test('Monitoring: partial Discord failure retains pending state and recovers without duplicating or losing messages', async () => {
  const store = new MemoryStore();
  const state = new State(store);
  const audit = new Audit(store);

  const channelMessages = new Map();
  let nextMsgId = 1;
  const sendCalls = [];
  const editCalls = [];
  let failSecondPageSend = true;

  const mockChannel = {
    id: 'ch_heatmaps_id',
    send: async (payload) => {
      // Fail only when sending the 2nd overflow page (p2: 11th member) on the first attempt
      if (failSecondPageSend && payload.embeds?.[0]?.data?.description?.includes('members 11–11')) {
        throw new Error('Discord 503 Service Unavailable');
      }
      const id = `msg_${nextMsgId++}`;
      const record = { id, author: { id: 'bot_user' }, embeds: payload.embeds || [], files: payload.files || [], components: payload.components || [] };
      channelMessages.set(id, { ...record, edit: async (p) => { editCalls.push({ id, payload: p }); Object.assign(record, p); return record; } });
      sendCalls.push({ id, payload });
      return channelMessages.get(id);
    },
    messages: {
      fetch: async (arg) => {
        if (typeof arg === 'string') {
          const found = channelMessages.get(arg);
          if (!found) { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
          return found;
        }
        const arr = [...channelMessages.values()].reverse();
        return { find: (pred) => arr.find(pred) };
      },
    },
  };

  const mockGuild = {
    channels: { fetch: async (id) => (id === 'ch_heatmaps_id' ? mockChannel : null) },
    members: { cache: new Map(), fetch: async () => {} },
  };
  const mockClient = { user: { id: 'bot_user' }, guilds: { cache: { get: () => mockGuild } } };
  const mockReconciler = { getObjectId: async (k) => (k === 'ch:github-contributions' ? 'ch_heatmaps_id' : null) };

  // Configure maxHeatmapMembersInline = 1 and 11 members -> 11 PNGs -> 2 Discord messages (10 embeds + 1 embed) for 2026-11
  await state.saveSettings({ maxHeatmapMembersInline: 1 });
  for (let i = 1; i <= 11; i++) {
    const uid = `u_${String(i).padStart(2, '0')}`;
    mockGuild.members.cache.set(uid, { displayName: `Dev ${i}` });
    await state.saveMember(uid, { id: uid, status: 'approved', github: { username: `dev_${i}` } });
  }

  let ghFetches = 0;
  const messages = new Messages({ client: mockClient, store, cfg: { discord: { guildId: 'g1' } }, reconciler: mockReconciler });
  const monitoring = new Monitoring({
    store, state, audit, client: mockClient, messages,
    cfg: { discord: { guildId: 'g1' }, github: { enabled: false } },
    github: {
      enabled: false,
      contributionCalendar: async (username, from) => {
        ghFetches++;
        const mKey = from.slice(0, 7);
        return { total: 3, days: [{ date: `${mKey}-01`, count: 3 }] };
      },
    },
    health: { record: () => {}, snapshot: () => 'ok' },
    ai: { summarizeActivity: async () => ({ text: null }) },
    activity: { collectAll: async () => [] },
    reports: { runAll: async () => {} },
  });

  const members = (await state.members()).filter((m) => m.github?.username && m.status === 'approved');
  const dec1 = new Date('2026-12-01T15:30:00Z');

  // Attempt 1: 2026-11 page 1 succeeds, page 2 fails mid-publish
  const m1 = await monitoring.syncMonthlyCalendars(members, { now: dec1, startMonth: '2026-11' });
  await assert.rejects(
    () => monitoring.publish([], new Map(), { monthlyData: m1, now: dec1 }),
    /Discord 503 Service Unavailable/
  );

  // Confirm data completed in Firestore, but publishedFinal stays FALSE because p2 failed!
  const novMid = await store.get('stats', 'heatmap:2026-11');
  assert.equal(novMid.completed, true);
  assert.equal(novMid.publishedFinal, false, 'must NOT mark publishedFinal true after partial Discord failure');
  const regP1 = await store.get('registry', 'msg:dash:heatmap:2026-11');
  assert.ok(regP1?.messageId, 'first message registered');
  assert.equal(await store.get('registry', 'msg:dash:heatmap:2026-11:p2'), null, 'failed second message not registered');

  // Attempt 2: Retry with Discord healthy
  failSecondPageSend = false;
  const ghFetchesBeforeRetry = ghFetches;
  const sendCountBeforeRetry = sendCalls.length;
  editCalls.length = 0;

  const m2 = await monitoring.syncMonthlyCalendars(members, { now: dec1, startMonth: '2026-11' });
  await monitoring.publish([], new Map(), { monthlyData: m2, now: dec1 });

  // Confirm 2026-11 data was reused (only 2026-12 fetched from GitHub = 11 fetches)
  assert.equal(ghFetches - ghFetchesBeforeRetry, 11, 'already-completed 2026-11 reused without re-fetching GitHub');
  // Confirm p1 was reused (no duplicate p1 send, no unnecessary edit since hash matches), p2 + 2026-12 created
  const regP2 = await store.get('registry', 'msg:dash:heatmap:2026-11:p2');
  assert.ok(regP2?.messageId);
  assert.equal(editCalls.some((e) => e.id === regP1.messageId), false, 'unchanged p1 reused without duplicate or redundant edit');
  assert.equal(sendCalls.length - sendCountBeforeRetry, 3, 'created only missing 2026-11:p2 and 2026-12 (2 pages)');

  const novDone = await store.get('stats', 'heatmap:2026-11');
  assert.equal(novDone.completed, true);
  assert.equal(novDone.publishedFinal, true, 'marked publishedFinal only after all monthly messages succeeded');
});

test('Monitoring: clamps current-month query end to now, excludes future IST dates, and keeps full historical months', async () => {
  const { monitoring, ctx, store, state } = setupMonitoringEnv();
  await state.saveMember('u1', { id: 'u1', status: 'approved', github: { username: 'alice_gh' } });

  const queries = [];
  ctx.github = {
    enabled: true,
    contributionCalendar: async (username, from, to) => {
      queries.push({ username, from, to });
      const mKey = from.slice(0, 7);
      if (mKey === '2026-11') {
        return {
          total: 10,
          days: [
            { date: '2026-11-01', count: 4 },
            { date: '2026-11-30', count: 6 },
          ],
        };
      }
      // Simulate future dates in December beyond Dec 10 IST
      return {
        total: 99,
        days: [
          { date: '2026-12-01', count: 3 },
          { date: '2026-12-10', count: 5 },
          { date: '2026-12-11', count: 40 },
          { date: '2026-12-25', count: 51 },
        ],
      };
    },
  };

  // Current time: Dec 10 2026 at 21:00 IST (15:30 UTC)
  const now = new Date('2026-12-10T15:30:00Z');
  const members = (await state.members()).filter((m) => m.github?.username && m.status === 'approved');
  const monthly = await monitoring.syncMonthlyCalendars(members, { now, startMonth: '2026-11' });

  const novQ = queries.find((q) => q.from.startsWith('2026-11'));
  const decQ = queries.find((q) => q.from.startsWith('2026-12'));
  assert.ok(novQ && decQ);

  // Completed historical month retains full-month bounds (Nov 1 .. Nov 30)
  assert.equal(novQ.from.slice(0, 10), '2026-11-01');
  assert.equal(novQ.to.slice(0, 10), '2026-11-30');
  assert.equal(monthly[0].cals.get('u1').total, 10);

  // Current month query end timestamp never exceeds `now` and uses IST date 2026-12-10
  assert.ok(new Date(decQ.to).getTime() <= now.getTime(), 'current month query `to` must not exceed current time');
  assert.equal(decQ.to.slice(0, 10), '2026-12-10');

  // Future dates (> 2026-12-10) excluded from stored stats and monthly payload counts
  const decSaved = await store.get('stats', 'heatmap:2026-12');
  assert.equal(decSaved.members.u1.total, 8, 'only 2026-12-01 (3) + 2026-12-10 (5) counted');
  assert.equal(decSaved.members.u1.days['2026-12-11'], undefined);
  assert.equal(decSaved.members.u1.days['2026-12-25'], undefined);

  // Even if future dates were injected manually in cals, monthlyHeatmapPayloads clamps them for current month
  const injected = new Map([['u1', {
    username: 'alice_gh',
    source: 'github',
    total: 99,
    counts: new Map([['2026-12-10', 5], ['2026-12-15', 94]]),
  }]]);
  const payloads = await monitoring.monthlyHeatmapPayloads('2026-12', injected, members, { completed: false, now });
  assert.equal(payloads.length, 1);
  // Compare PNG against a clean map containing only <= 2026-12-10 (buffer equality proves rendered counts exclude 2026-12-15)
  const cleanOnly = new Map([['u1', {
    username: 'alice_gh',
    source: 'github',
    total: 5,
    counts: new Map([['2026-12-10', 5]]),
  }]]);
  const cleanPayloads = await monitoring.monthlyHeatmapPayloads('2026-12', cleanOnly, members, { completed: false, now });
  assert.equal(Buffer.compare(payloads[0].files[0].attachment, cleanPayloads[0].files[0].attachment), 0, 'rendered PNG excludes future dates beyond todayIST');
});

test('Monitoring: monthly page reduction retires overflow messages and Messages recovers tagged messages beyond 50 history entries', async () => {
  const store = new MemoryStore();
  const state = new State(store);
  const audit = new Audit(store);

  const orderedMsgs = [];
  const deletedIds = [];
  let nextId = 1;

  const makeMsgObj = (id, payload) => {
    const rec = {
      id,
      author: { id: 'bot_user' },
      embeds: payload.embeds || [],
      files: payload.files || [],
      components: payload.components || [],
    };
    rec.edit = async (p) => { Object.assign(rec, p); return rec; };
    rec.delete = async () => {
      deletedIds.push(id);
      const idx = orderedMsgs.findIndex((x) => x.id === id);
      if (idx !== -1) orderedMsgs.splice(idx, 1);
    };
    return rec;
  };

  const mockChannel = {
    id: 'ch_heatmaps_id',
    send: async (payload) => {
      const m = makeMsgObj(`msg_${String(nextId++).padStart(4, '0')}`, payload);
      orderedMsgs.push(m);
      return m;
    },
    messages: {
      fetch: async (arg) => {
        if (typeof arg === 'string') {
          const found = orderedMsgs.find((m) => m.id === arg);
          if (!found) { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
          return found;
        }
        const limit = arg?.limit ?? 50;
        const newestFirst = [...orderedMsgs].reverse();
        const startIdx = arg?.before ? newestFirst.findIndex((m) => m.id === arg.before) + 1 : 0;
        const slice = newestFirst.slice(startIdx, startIdx + limit);
        slice.last = () => slice[slice.length - 1];
        Object.defineProperty(slice, 'size', { value: slice.length, configurable: true });
        return slice;
      },
    },
  };

  const mockGuild = {
    channels: { fetch: async (id) => (id === 'ch_heatmaps_id' ? mockChannel : null) },
    members: { cache: new Map(), fetch: async () => {} },
  };
  const mockClient = { user: { id: 'bot_user' }, guilds: { cache: { get: () => mockGuild } } };
  const messages = new Messages({
    client: mockClient,
    store,
    cfg: { discord: { guildId: 'g1' } },
    reconciler: { getObjectId: async (k) => (k === 'ch:github-contributions' ? 'ch_heatmaps_id' : null) },
  });

  await state.saveSettings({ maxHeatmapMembersInline: 1 });
  for (let i = 1; i <= 11; i++) {
    const uid = `u_${String(i).padStart(2, '0')}`;
    mockGuild.members.cache.set(uid, { displayName: `Dev ${i}` });
    await state.saveMember(uid, { id: uid, status: 'approved', github: { username: `dev_${i}` } });
  }

  const monitoring = new Monitoring({
    store, state, audit, client: mockClient, messages,
    cfg: { discord: { guildId: 'g1' }, github: { enabled: false } },
    github: { enabled: false, contributionCalendar: async (_, from) => ({ total: 1, days: [{ date: `${from.slice(0, 7)}-01`, count: 1 }] }) },
    health: { record: () => {}, snapshot: () => 'ok' },
    ai: { summarizeActivity: async () => ({ text: null }) },
    activity: { collectAll: async () => [] },
    reports: { runAll: async () => {} },
  });

  const dec5 = new Date('2026-12-05T10:00:00Z');
  const members11 = (await state.members()).filter((m) => m.github?.username && m.status === 'approved');
  const m1 = await monitoring.syncMonthlyCalendars(members11, { now: dec5, startMonth: '2026-12' });
  await monitoring.publish([], new Map(), { monthlyData: m1, now: dec5 });

  const regP2 = await store.get('registry', 'msg:dash:heatmap:2026-12:p2');
  assert.ok(regP2?.messageId, '2026-12 overflow page p2 created');

  // Reduce active linked members from 11 to 5 (now fits in 1 page <= 10 embeds) before finalization
  for (let i = 6; i <= 11; i++) {
    await state.saveMember(`u_${String(i).padStart(2, '0')}`, { status: 'unassigned', github: null });
  }
  const members5 = (await state.members()).filter((m) => m.github?.username && m.status === 'approved');
  const m2 = await monitoring.syncMonthlyCalendars(members5, { now: dec5, startMonth: '2026-12' });
  await monitoring.publish([], new Map(), { monthlyData: m2, now: dec5 });

  assert.equal(deletedIds.includes(regP2.messageId), true, 'obsolete :p2 message deleted from Discord');
  assert.equal(await store.get('registry', 'msg:dash:heatmap:2026-12:p2'), null, 'obsolete :p2 registry entry removed');

  // Push 130 newer unrelated messages into the channel, then wipe registry for dash:heatmap & dash:heatmap:2026-12
  const origOverviewId = (await store.get('registry', 'msg:dash:heatmap')).messageId;
  const origDecId = (await store.get('registry', 'msg:dash:heatmap:2026-12')).messageId;
  for (let k = 0; k < 130; k++) {
    await mockChannel.send({ embeds: [{ footer: { text: `other-note-${k}` } }] });
  }
  await store.delete('registry', 'msg:dash:heatmap');
  await store.delete('registry', 'msg:dash:heatmap:2026-12');

  const m3 = await monitoring.syncMonthlyCalendars(members5, { now: dec5, startMonth: '2026-12' });
  await monitoring.publish([], new Map(), { monthlyData: m3, now: dec5 });

  assert.equal((await store.get('registry', 'msg:dash:heatmap')).messageId, origOverviewId, 'exact overview tag adopted beyond 50 messages without matching 2026-12');
  assert.equal((await store.get('registry', 'msg:dash:heatmap:2026-12')).messageId, origDecId, '2026-12 message adopted beyond 130 newer messages');
});

test('monitoring: leaderboardPayloads handles empty snapshots without fallback and enforces Discord embed/message limits for large teams', () => {
  const { monitoring } = setupMonitoringEnv();

  // 1. PMs exist, snaps empty -> must render TEAM CONTRIBUTION LEADERBOARD, NEVER server-wide cals totals
  const twoPms = [
    { id: 'pm_1', name: 'Alpha', discordUserId: 'pm_u1', repo: { owner: 'org', name: 'alpha' } },
    { id: 'pm_2', name: 'Beta', discordUserId: 'pm_u2', repo: null },
  ];
  const emptySnapsPayload = monitoring.leaderboardPayload(
    new Map([['u1', { counts: new Map([[dayKeyIST(new Date()), 99]]) }]]),
    [{ id: 'u1', pmId: 'pm_1', github: { username: 'alice' } }],
    new Map([['u1', 'Alice']]),
    30,
    { pms: twoPms, snaps: [] }
  );
  assert.match(emptySnapsPayload.embeds[0].data.title, /^TEAM CONTRIBUTION LEADERBOARD/);
  assert.doesNotMatch(JSON.stringify(emptySnapsPayload.embeds[0].data), /99/);
  assert.match(emptySnapsPayload.embeds[0].data.fields[0].value, /Repository activity not collected yet/);
  assert.match(emptySnapsPayload.embeds[0].data.fields[1].value, /Repository not configured/);

  // 2. Large scale: 28 PMs, with PM #1 having 22 members (exceeds 1024-char single field & 25 fields total)
  const manyPms = [];
  const manyMembers = [];
  const manyNames = new Map();
  const manySnaps = [];
  for (let p = 1; p <= 28; p++) {
    const pmId = `pm_${p}`;
    manyPms.push({ id: pmId, name: `Project Manager Team ${p}`, discordUserId: `pm_user_${p}`, repo: { owner: 'ipdc-org', name: `project-repository-${p}` } });
    const count = p === 1 ? 22 : 3;
    const commits = [];
    for (let m = 1; m <= count; m++) {
      const uid = `u_${p}_${m}`;
      manyMembers.push({ id: uid, pmId, github: { username: `dev_${p}_${m}` } });
      manyNames.set(uid, `Developer Full Name ${p}-${m}`);
      commits.push({ userId: uid, date: new Date().toISOString() });
    }
    manySnaps.push({ pmId, ok: true, commits });
  }

  const pages = monitoring.leaderboardPayloads(new Map(), manyMembers, manyNames, 30, { pms: manyPms, snaps: manySnaps });
  assert.ok(pages.length >= 2, 'large PM/member list splits cleanly across multiple Discord messages');

  const allText = pages.map((pg) => JSON.stringify(pg.embeds.map((e) => e.toJSON()))).join('\n');
  for (const p of manyPms) {
    assert.ok(allText.includes(p.name), `PM ${p.name} must not be silently dropped`);
  }
  for (let m = 1; m <= 22; m++) {
    assert.ok(allText.includes(`Developer Full Name 1-${m}`), `Large team member 1-${m} must not be dropped`);
  }

  for (const pg of pages) {
    assert.ok(pg.embeds.length <= 10);
    let msgTotalChars = 0;
    for (const emb of pg.embeds) {
      const d = emb.toJSON();
      assert.ok((d.fields || []).length <= 25, 'embed <= 25 fields');
      let embChars = (d.title?.length || 0) + (d.description?.length || 0) + (d.footer?.text?.length || 0);
      for (const f of d.fields || []) {
        assert.ok(f.name.length <= 256, `field.name <= 256 (got ${f.name.length})`);
        assert.ok(f.value.length <= 1024, `field.value <= 1024 (got ${f.value.length})`);
        embChars += f.name.length + f.value.length;
      }
      assert.ok(embChars < 6000, `embed chars < 6000 (got ${embChars})`);
      msgTotalChars += embChars;
    }
    assert.ok(msgTotalChars < 6000, `message total embed chars < 6000 (got ${msgTotalChars})`);
  }
});

test('monitoring: unscheduled dashboard refresh updates dashboards without running reports/alerts or blocking catchUp, and upgrades overlapping scheduled run', async () => {
  const { monitoring, ctx, store, state, sentMessages } = setupMonitoringEnv();
  ctx.messages.ensure = async (key, _chKey, payload) => {
    sentMessages.set(key, payload);
    return { id: key };
  };
  const pm = await state.createPm({ name: 'Alpha', discordUserId: 'pm_1' });
  await state.updatePm(pm.id, { repo: { owner: 'org', name: 'alpha' } });
  await state.saveMember('u1', { id: 'u1', pmId: pm.id, status: 'approved', github: { username: 'alice_gh' } });

  let reportRuns = 0;
  ctx.monitoring = monitoring;
  ctx.health = { record: () => {}, snapshot: () => 'ok' };
  ctx.ai = { summarizeActivity: async () => ({ text: null }) };
  ctx.github = { enabled: true, contributionCalendar: async () => ({ total: 4, days: [{ date: `${monthKeyIST()}-01`, count: 4 }] }) };
  ctx.activity = {
    collectAll: async () => [{
      pmId: pm.id,
      pmName: pm.name,
      ok: true,
      repo: 'org/alpha',
      commits: [{ sha: 'abc1234567', message: 'feat: test commit', url: 'https://github.com/org/alpha/commit/abc1234567', userId: 'u1', date: new Date().toISOString(), branches: ['main'] }],
      pulls: [],
      branches: [{ name: 'main' }],
    }],
    snapshot: new Map(),
  };
  ctx.reports = { runAll: async () => { reportRuns++; } };

  // 1. Unscheduled deploy refresh must update dashboards without marking jobs/daily or running reports
  await monitoring.refreshAll({ scheduled: false });
  assert.equal(reportRuns, 0, 'unscheduled refresh must not run daily reports');
  assert.equal(await store.get('jobs', 'daily'), null, 'unscheduled refresh must not set jobs/daily.lastRunAt');
  assert.ok(sentMessages.has('dash:leaderboard'), 'leaderboard updated on unscheduled refresh');

  const scheduler = new Scheduler(ctx);
  assert.equal(await scheduler.catchUp(), true, 'catchUp still runs missed scheduled job after unscheduled refresh');
  await monitoring.running;
  assert.equal(reportRuns, 1, 'catchUp ran scheduled daily reports');
  assert.ok((await store.get('jobs', 'daily'))?.lastRunAt, 'scheduled run persisted jobs/daily');

  // 2. Overlapping scheduled refresh queued when unscheduled refresh is already in flight
  let resolveSlow;
  const slowGate = new Promise((r) => { resolveSlow = r; });
  ctx.activity.collectAll = async () => {
    await slowGate;
    return [{ pmId: pm.id, pmName: pm.name, ok: true, repo: 'org/alpha', commits: [], pulls: [], branches: [] }];
  };
  const pUnsched = monitoring.refreshAll({ scheduled: false });
  const pSched = monitoring.refreshAll({ scheduled: true });
  resolveSlow();
  await pUnsched;
  await pSched;
  if (monitoring.running) await monitoring.running;
  assert.equal(reportRuns, 2, '9 PM scheduled run was not dropped by an in-flight unscheduled refresh');
});

test('gh:browse: real Router dispatch acknowledges before slow Firestore/member ops, paginates without double-ack, and handles post-defer errors safely', async () => {
  const { monitoring, ctx, store, state } = setupMonitoringEnv();
  await state.saveMember('u1', { id: 'u1', status: 'approved', github: { username: 'alice_gh' } });
  await monitoring.saveStats(new Map([['u1', { username: 'alice_gh', source: 'github', total: 5, counts: new Map([[`${monthKeyIST()}-01`, 5]]) }]]), { month: monthKeyIST() });

  const timeline = [];
  let shouldThrow = false;
  const slowMonitoring = Object.create(monitoring);
  slowMonitoring.loadStats = async () => {
    timeline.push('loadStats:start');
    await new Promise((r) => setTimeout(r, 40));
    if (shouldThrow) throw new Error('Firestore timeout');
    timeline.push('loadStats:end');
    return monitoring.loadStats();
  };

  const router = new Router();
  router.ctx = { ...ctx, monitoring: slowMonitoring };
  registerGithub(router, router.ctx);

  const makeInteraction = (customId, { ephemeral = false } = {}) => {
    const acks = [];
    return {
      customId,
      user: { id: 'u1' },
      deferred: false,
      replied: false,
      message: ephemeral ? { flags: { has: (f) => f === 64 } } : { flags: { has: () => false } },
      acks,
      isButton: () => true,
      isChatInputCommand: () => false,
      isAnySelectMenu: () => false,
      isModalSubmit: () => false,
      deferReply: async (opts) => {
        if (acks.length) throw new Error('InteractionAlreadyReplied');
        timeline.push('deferReply');
        acks.push({ op: 'deferReply', opts });
        thisDeferred(opts);
      },
      deferUpdate: async () => {
        if (acks.length) throw new Error('InteractionAlreadyReplied');
        timeline.push('deferUpdate');
        acks.push({ op: 'deferUpdate' });
        iObj.deferred = true;
      },
      update: async () => { throw new Error('update must not be called instead of deferUpdate+editReply'); },
      reply: async () => { throw new Error('reply must not be called when deferred'); },
      followUp: async (p) => { acks.push({ op: 'followUp', p }); return { id: 'fu' }; },
      editReply: async (p) => {
        if (!iObj.deferred) throw new Error('InteractionNotReplied');
        timeline.push('editReply');
        acks.push({ op: 'editReply', p });
        return { id: 'ed' };
      },
    };
    function thisDeferred() { iObj.deferred = true; }
  };
  let iObj;

  // 1. Initial channel click: deferReply BEFORE loadStats, editReply once
  iObj = makeInteraction('gh:browse:0', { ephemeral: false });
  await router.dispatch(iObj);
  assert.deepEqual(timeline.slice(0, 4), ['deferReply', 'loadStats:start', 'loadStats:end', 'editReply']);
  assert.deepEqual(iObj.acks.map((a) => a.op), ['deferReply', 'editReply']);
  assert.equal(iObj.acks[0].opts.flags, 64);

  // 2. Ephemeral pagination click: deferUpdate BEFORE loadStats, editReply with attachments: []
  timeline.length = 0;
  iObj = makeInteraction('gh:browse:1', { ephemeral: true });
  await router.dispatch(iObj);
  assert.deepEqual(timeline, ['deferUpdate', 'loadStats:start', 'loadStats:end', 'editReply']);
  assert.deepEqual(iObj.acks.map((a) => a.op), ['deferUpdate', 'editReply']);
  assert.deepEqual(iObj.acks[1].p.attachments, []);

  // 3. Error after deferReply -> Router error handler uses editReply once without double-ack
  timeline.length = 0;
  shouldThrow = true;
  iObj = makeInteraction('gh:browse:0', { ephemeral: false });
  await router.dispatch(iObj);
  assert.deepEqual(iObj.acks.map((a) => a.op), ['deferReply', 'editReply']);
  assert.match(iObj.acks[1].p.content, /Something went wrong/);
});
