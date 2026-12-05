import { AttachmentBuilder, ButtonStyle, StringSelectMenuBuilder, UserSelectMenuBuilder } from 'discord.js';
import { createLogger } from '../utils/logger.js';
import { dayKeyIST, fmtIST, mapLimit, sha, truncate } from '../utils/misc.js';
import { KEYS } from '../core/structure.js';
import { BRAND } from '../config/constants.js';
import { bar, button, embed, row } from '../ui.js';
import { Activity } from './activity.js';
import { monthGridDays, renderHeatmaps } from './render.js';
import { pmGithubActivityIntroPayload } from '../core/workspace.js';

const log = createLogger('monitoring');
const DAY = 86400000;
const NOTE = 'Activity counts are evidence of GitHub activity, not a definitive productivity score.';
export const HEATMAP_START_MONTH = '2026-11';

export function isoIST(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const hh = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')}T${hh}:${get('minute')}:${get('second')}+05:30`;
}

export function monthKeyIST(date = new Date()) {
  return dayKeyIST(date).slice(0, 7);
}

export function monthBounds(monthKey) {
  const info = monthGridDays(monthKey);
  const fromDate = `${info.month}-01`;
  const toDate = `${info.month}-${String(info.daysInMonth).padStart(2, '0')}`;
  return {
    ...info,
    fromDate,
    toDate,
    from: `${fromDate}T00:00:00+05:30`,
    to: `${toDate}T23:59:59+05:30`,
    label: `${info.monthName} ${info.year}`,
    shortLabel: `${info.shortMonth} 1–${info.daysInMonth}, ${info.year}`,
  };
}

export function monthsBetween(startMonth, endMonth) {
  const s = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(startMonth || ''));
  const e = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(endMonth || ''));
  if (!s || !e) throw new Error(`Invalid month range: ${startMonth}..${endMonth}`);
  let sy = Number(s[1]);
  let sm = Number(s[2]);
  const ey = Number(e[1]);
  const em = Number(e[2]);
  if (sy > ey || (sy === ey && sm > em)) return [`${e[1]}-${e[2]}`];
  const out = [];
  while (sy < ey || (sy === ey && sm <= em)) {
    out.push(`${String(sy).padStart(4, '0')}-${String(sm).padStart(2, '0')}`);
    sm++;
    if (sm > 12) { sm = 1; sy++; }
  }
  return out;
}

function mergeMonthlyCals(monthlyData) {
  const merged = new Map();
  for (const mData of monthlyData || []) {
    for (const [id, v] of mData.cals || []) {
      const cur = merged.get(id) || { username: v.username, source: v.source, total: 0, counts: new Map() };
      for (const [d, n] of v.counts || []) {
        cur.counts.set(d, n);
        cur.total += n;
      }
      merged.set(id, cur);
    }
  }
  return merged;
}

export class Monitoring {
  constructor(ctx) {
    this.ctx = ctx;
    this.running = null;
    this._runningScheduled = false;
    this._pendingScheduled = false;
    this.debounce = new Map();
    this.lastRun = null;
    this.reportStatus = new Map();
  }
  get c() { return this.ctx; }

  // ------------------------------------------------------------------ data
  async loadCalendars(members, weeks, snapshots = []) {
    const out = new Map();
    const toDateObj = new Date();
    const to = toDateObj.toISOString();
    const rawFrom = new Date(toDateObj.getTime() - (weeks * 7 + 7) * DAY);
    const jan1 = new Date(Date.UTC(toDateObj.getUTCFullYear(), 0, 1, 0, 0, 0));
    const from = (rawFrom < jan1 ? jan1 : rawFrom).toISOString();
    const commitsByUser = new Map();
    for (const d of (snapshots || [])) if (d.ok) for (const c of (d.commits || [])) if (c.userId) (commitsByUser.get(c.userId) || commitsByUser.set(c.userId, []).get(c.userId)).push(c);
    await mapLimit(members, 4, async (m) => {
      const username = m.github?.username;
      if (!username) return;
      try {
        const cal = await this.c.github.contributionCalendar(username, from, to);
        out.set(m.id, { username, source: 'github', total: cal.total, counts: new Map(cal.days.filter((d) => d.count > 0).map((d) => [d.date, d.count])) });
      } catch (e) {
        const list = commitsByUser.get(m.id) || [];
        const counts = Activity.dayCountsFromCommits(list.map((x) => ({ ...x, userId: m.id })), m.id);
        out.set(m.id, { username, source: 'repo', total: list.length, counts });
        log.debug(`calendar fallback for member (${e.message})`);
      }
    });
    return out;
  }

  /** Fetch exact GitHub profile contributions for a single calendar month ('YYYY-MM') across all linked members. */
  async loadMonthCalendars(members, monthKey, { savedCals = new Map(), now = new Date() } = {}) {
    const { from, to, fromDate, toDate } = monthBounds(monthKey);
    const isCurrentMonth = monthKey === monthKeyIST(now);
    const todayIST = dayKeyIST(now);
    const effectiveToDate = isCurrentMonth && todayIST < toDate ? todayIST : toDate;
    const effectiveTo = isCurrentMonth
      ? (now.getTime() < new Date(to).getTime() ? isoIST(now) : to)
      : to;
    const out = new Map();
    for (const m of members) {
      const username = m.github?.username;
      if (!username) continue;
      const prev = savedCals.get(m.id);
      if (prev && prev.username?.toLowerCase() === username.toLowerCase()) {
        const clampedCounts = new Map();
        let clampedTotal = 0;
        for (const [d, n] of prev.counts || []) {
          if (d >= fromDate && d <= effectiveToDate && n > 0) {
            clampedCounts.set(d, n);
            clampedTotal += n;
          }
        }
        out.set(m.id, { ...prev, total: clampedTotal, counts: clampedCounts });
      }
    }
    let failedCount = 0;
    await mapLimit(members, 4, async (m) => {
      const username = m.github?.username;
      if (!username) return;
      try {
        const cal = await this.c.github.contributionCalendar(username, from, effectiveTo);
        const counts = new Map();
        let total = 0;
        for (const d of cal.days || []) {
          if (d.date >= fromDate && d.date <= effectiveToDate && d.count > 0) {
            counts.set(d.date, d.count);
            total += d.count;
          }
        }
        out.set(m.id, { username, source: 'github', total, counts, updatedAt: Date.now() });
      } catch (e) {
        failedCount++;
        log.warn(`monthly calendar fetch failed for ${username} (${monthKey}): ${e.message}`);
      }
    });
    return { cals: out, failedCount };
  }

  async saveMonthStats(monthKey, cals, { completed = false, finalizedAt = null, publishedFinal = false, publishedFinalAt = null } = {}) {
    const members = {};
    for (const [id, v] of cals) {
      members[id] = {
        username: v.username,
        source: v.source || 'github',
        total: v.total,
        days: Object.fromEntries(v.counts || []),
        updatedAt: v.updatedAt || Date.now(),
      };
    }
    await this.c.store.set('stats', `heatmap:${monthKey}`, {
      month: monthKey,
      completed: Boolean(completed),
      finalizedAt: completed ? (finalizedAt || Date.now()) : null,
      publishedFinal: Boolean(publishedFinal),
      publishedFinalAt: publishedFinal ? (publishedFinalAt || Date.now()) : null,
      updatedAt: Date.now(),
      members,
    });
  }

  async loadMonthStats(monthKey) {
    const s = await this.c.store.get('stats', `heatmap:${monthKey}`);
    const out = new Map();
    for (const [id, v] of Object.entries(s?.members || {})) {
      out.set(id, { ...v, counts: new Map(Object.entries(v.days || {})) });
    }
    return {
      month: monthKey,
      completed: Boolean(s?.completed),
      finalizedAt: s?.finalizedAt || null,
      publishedFinal: Boolean(s?.publishedFinal),
      publishedFinalAt: s?.publishedFinalAt || null,
      updatedAt: s?.updatedAt || null,
      cals: out,
    };
  }

  async markMonthPublishedFinal(monthKey) {
    await this.c.store.merge('stats', `heatmap:${monthKey}`, {
      publishedFinal: true,
      publishedFinalAt: Date.now(),
    });
  }

  async syncMonthlyCalendars(members, { now = new Date(), startMonth = HEATMAP_START_MONTH } = {}) {
    const currentMonth = monthKeyIST(now);
    const months = monthsBetween(startMonth, currentMonth);
    const monthlyData = [];
    for (const mKey of months) {
      const saved = await this.loadMonthStats(mKey);
      const isPastMonth = mKey < currentMonth;
      if (isPastMonth && saved.completed && saved.publishedFinal) {
        monthlyData.push({ month: mKey, completed: true, publishedFinal: true, updatedAt: saved.updatedAt, cals: saved.cals });
        continue;
      }
      if (isPastMonth && saved.completed && !saved.publishedFinal) {
        monthlyData.push({ month: mKey, completed: true, publishedFinal: false, updatedAt: saved.updatedAt, cals: saved.cals });
        continue;
      }
      const { cals, failedCount } = await this.loadMonthCalendars(members, mKey, { savedCals: saved.cals, now });
      if (members.length > 0 && failedCount === members.length && saved.cals.size > 0) {
        monthlyData.push({ month: mKey, completed: false, publishedFinal: false, updatedAt: saved.updatedAt, cals: saved.cals });
        continue;
      }
      const completed = isPastMonth && failedCount === 0;
      const nowMs = Date.now();
      await this.saveMonthStats(mKey, cals, { completed, finalizedAt: completed ? nowMs : null, publishedFinal: false });
      if (mKey === currentMonth) {
        await this.saveStats(cals, { month: mKey });
      }
      monthlyData.push({ month: mKey, completed, publishedFinal: false, updatedAt: nowMs, cals });
    }
    return monthlyData;
  }

  async saveStats(cals, { month = monthKeyIST() } = {}) {
    const members = {};
    for (const [id, v] of cals) members[id] = { username: v.username, source: v.source, total: v.total, days: Object.fromEntries(v.counts) };
    await this.c.store.set('stats', 'heatmap', { month, updatedAt: Date.now(), members });
  }
  async loadStats() {
    const s = await this.c.store.get('stats', 'heatmap');
    if (s?.members) {
      const out = new Map();
      for (const [id, v] of Object.entries(s.members)) out.set(id, { ...v, counts: new Map(Object.entries(v.days || {})) });
      return { month: s.month || monthKeyIST(), updatedAt: s.updatedAt || null, cals: out };
    }
    const curMonth = monthKeyIST();
    const cur = await this.loadMonthStats(curMonth);
    return { month: curMonth, updatedAt: cur.updatedAt, cals: cur.cals };
  }

  async names(ids) {
    const g = this.c.client.guilds.cache.get(this.c.cfg.discord.guildId); const out = new Map();
    try { if (ids.length) await g.members.fetch({ user: ids }); } catch { /* partial ok */ }
    for (const id of ids) out.set(id, g.members.cache.get(id)?.displayName || id);
    return out;
  }

  windowTotal(cal, days) {
    const cut = dayKeyIST(new Date(Date.now() - days * DAY)); let t = 0;
    for (const [d, n] of cal.counts) if (d >= cut) t += n; return t;
  }

  // ------------------------------------------------------------------ payload builders
  async heatmapPayload(cals, members, { page = 0, per = null, ephemeral = false, month = null } = {}) {
    const s = await this.c.state.settings(); const per_ = per ?? s.maxHeatmapMembersInline;
    const targetMonth = month || monthKeyIST();
    const bounds = monthBounds(targetMonth);
    const names = await this.names(members.map((m) => m.id));
    const ranked = members.filter((m) => cals.has(m.id)).sort((a, b) => cals.get(b.id).total - cals.get(a.id).total);
    const slice = ranked.slice(page * per_, page * per_ + per_);
    const rows = slice.map((m) => ({ label: names.get(m.id), sub: `github.com/${m.github.username}`, total: cals.get(m.id).total, counts: cals.get(m.id).counts }));
    const png = renderHeatmaps(rows, { month: targetMonth });
    const file = new AttachmentBuilder(png, { name: 'heatmaps.png' });
    const pages = Math.max(1, Math.ceil(ranked.length / per_));
    const e = embed({ title: 'GITHUB CONTRIBUTION HEATMAPS', description: `${bounds.label} (${bounds.shortLabel}) — ${ranked.length} registered member${ranked.length === 1 ? '' : 's'}${ephemeral ? ` — page ${page + 1} of ${pages}` : pages > 1 ? ` — showing top ${per_}; use Browse Members for everyone` : ''}\nUpdated ${fmtIST(Date.now())} (refreshed daily at 9:00 PM IST)`, color: BRAND.accent, footer: null });
    e.setImage('attachment://heatmaps.png');
    const mem = new UserSelectMenuBuilder().setCustomId('gh:member').setPlaceholder('View a member’s recent commits');
    const components = ephemeral
      ? [row(button(`gh:browse:${page - 1}`, 'PREVIOUS', ButtonStyle.Secondary, page <= 0), button(`gh:browse:${page + 1}`, 'NEXT', ButtonStyle.Secondary, page >= pages - 1))]
      : [row(button('gh:browse:0', 'BROWSE MEMBERS', ButtonStyle.Primary), button('gh:mine', 'MY RECENT ACTIVITY')), row(mem)];
    return { embeds: [e], files: [file], components, hashExtra: sha(png) };
  }

  heatmapOverviewPayload(monthlyData, members) {
    const lines = (monthlyData || []).map((mData) => {
      const b = monthBounds(mData.month);
      return `• **${b.label}** (${b.shortLabel}) — ${mData.completed ? 'Completed & preserved' : 'Current month (updated daily at 9:00 PM IST)'}`;
    });
    const mem = new UserSelectMenuBuilder().setCustomId('gh:member').setPlaceholder('View a member’s recent commits');
    const e = embed({
      title: 'GITHUB CONTRIBUTION HEATMAPS',
      color: BRAND.accent,
      description:
        `${members.length} registered member${members.length === 1 ? '' : 's'} with linked GitHub profiles.\n` +
        'Separate calendar-month heatmaps are displayed chronologically below.\n\n' +
        (lines.join('\n') || 'No monthly heatmaps collected yet.'),
      footer: null,
    });
    return {
      embeds: [e],
      components: [
        row(button('gh:browse:0', 'BROWSE MEMBERS', ButtonStyle.Primary), button('gh:mine', 'MY RECENT ACTIVITY')),
        row(mem),
      ],
    };
  }

  async monthlyHeatmapPayloads(monthKey, cals, members, { completed = false, updatedAt = Date.now(), per = null, now = new Date() } = {}) {
    const s = await this.c.state.settings();
    const per_ = Math.max(1, per ?? s.maxHeatmapMembersInline ?? 12);
    const bounds = monthBounds(monthKey);
    const isCurrentMonth = monthKey === monthKeyIST(now);
    const todayIST = dayKeyIST(now);
    const effectiveToDate = isCurrentMonth && todayIST < bounds.toDate ? todayIST : bounds.toDate;
    const names = await this.names(members.map((m) => m.id));
    const clampMonth = (cal) => {
      const clampedCounts = new Map();
      let sum = 0;
      for (const [d, n] of cal?.counts || []) {
        if (d >= bounds.fromDate && d <= effectiveToDate && n > 0) {
          clampedCounts.set(d, n);
          sum += n;
        }
      }
      return { counts: clampedCounts, total: sum };
    };
    const ranked = members
      .filter((m) => cals.has(m.id))
      .map((m) => {
        const clamped = clampMonth(cals.get(m.id));
        return { m, counts: clamped.counts, monthTotal: clamped.total };
      })
      .sort((a, b) => b.monthTotal - a.monthTotal || (names.get(a.m.id) || '').localeCompare(names.get(b.m.id) || ''));

    const slices = [];
    for (let i = 0; i < Math.max(1, ranked.length); i += per_) {
      slices.push(ranked.slice(i, i + per_));
    }

    const embedsAndFiles = slices.map((slice, idx) => {
      const rows = slice.map(({ m, counts, monthTotal }) => ({
        label: names.get(m.id),
        sub: `github.com/${m.github.username}`,
        total: monthTotal,
        counts,
      }));
      const png = renderHeatmaps(rows, { month: monthKey });
      const filename = `heatmaps-${monthKey}-${idx + 1}.png`;
      const file = new AttachmentBuilder(png, { name: filename });
      const startNum = idx * per_ + 1;
      const endNum = idx * per_ + slice.length;
      const statusText = completed ? 'Completed month (preserved)' : `Updated ${fmtIST(updatedAt)} (daily at 9:00 PM IST)`;
      const rangeText = ranked.length > per_ ? `Showing members ${startNum}–${endNum} of ${ranked.length}` : `${ranked.length} member${ranked.length === 1 ? '' : 's'}`;
      const e = embed({
        title: `${bounds.label.toUpperCase()} (${bounds.shortLabel})`,
        description: `${rangeText}\n${statusText}`,
        color: BRAND.accent,
        footer: null,
      });
      e.setImage(`attachment://${filename}`);
      return { embed: e, file, hash: sha(png) };
    });

    // Discord allows up to 10 embeds & 10 file attachments per message.
    const messagesOut = [];
    for (let i = 0; i < embedsAndFiles.length; i += 10) {
      const group = embedsAndFiles.slice(i, i + 10);
      messagesOut.push({
        embeds: group.map((g) => g.embed),
        files: group.map((g) => g.file),
        hashExtra: sha(group.map((g) => g.hash).join(':')),
      });
    }
    return messagesOut;
  }

  leaderboardPayloads(cals, members, names, days, { pms = [], snaps = [] } = {}) {
    const cut = dayKeyIST(new Date(Date.now() - days * DAY));

    // When at least one PM exists, always render the PM-grouped team leaderboard (never server-wide profile totals).
    if (pms.length > 0) {
      const fields = [];
      for (const pm of pms) {
        const snap = snaps.find((s) => s.pmId === pm.id);
        const repoStr = pm.repo ? `[${pm.repo.owner}/${pm.repo.name}](https://github.com/${pm.repo.owner}/${pm.repo.name})` : '*(Repository not configured)*';
        const teamMembers = members.filter((m) => m.pmId === pm.id);
        const heading = truncate(pm.discordUserId ? `📁 Team ${pm.name} (PM: <@${pm.discordUserId}>)` : `📁 Team ${pm.name}`, 256);
        const contHeading = truncate(`📁 Team ${pm.name} (cont.)`, 256);

        let lines;
        if (!pm.repo || !snap?.ok) {
          const reason = !pm.repo ? 'Repository not configured.' : (snap?.error || 'Repository activity not collected yet.');
          lines = [`Repository: ${repoStr}`, `*${reason}*`];
        } else {
          // Calculate member commits to this PM repository within the specified window
          const memberCounts = new Map();
          for (const m of teamMembers) memberCounts.set(m.id, 0);

          for (const c of (snap.commits || [])) {
            if (!c.userId) continue;
            const cDate = dayKeyIST(new Date(c.date));
            if (cDate >= cut) {
              memberCounts.set(c.userId, (memberCounts.get(c.userId) || 0) + 1);
            }
          }

          const rankedTeam = teamMembers
            .map((m) => ({ m, count: memberCounts.get(m.id) || 0 }))
            .sort((a, b) => b.count - a.count);

          const maxCount = rankedTeam[0]?.count || 0;
          const memberLines = rankedTeam.map((r, i) => {
            const name = names.get(r.m.id) || `<@${r.m.id}>`;
            return truncate(`**${i + 1}.** ${name} (<@${r.m.id}>) — ${r.count} commit${r.count === 1 ? '' : 's'} \`${bar(r.count, maxCount, 8)}\``, 1024);
          });
          lines = [`Repository: ${repoStr}`, ...(memberLines.length ? memberLines : ['No registered team members yet.'])];
        }

        // Split PM section across continuation fields to stay strictly within Discord's 1024-char field value limit.
        let partIdx = 0;
        let curVal = '';
        for (const rawLine of lines) {
          const line = truncate(rawLine, 1024);
          const next = curVal ? `${curVal}\n${line}` : line;
          if (next.length > 1024) {
            if (curVal) {
              fields.push({ name: partIdx === 0 ? heading : contHeading, value: curVal });
              partIdx++;
            }
            curVal = line;
          } else {
            curVal = next;
          }
        }
        if (curVal) {
          fields.push({ name: partIdx === 0 ? heading : contHeading, value: curVal });
        }
      }

      // Pack fields into embeds (<= 25 fields, safely < 6000 chars total per embed & per Discord message).
      const EMBED_CHAR_BUDGET = 5400;
      const baseTitle = `TEAM CONTRIBUTION LEADERBOARD — LAST ${days} DAYS`;
      const contTitle = `${baseTitle} (cont.)`;
      const baseDesc = truncate(`Team repository contributions over the last ${days} days.\nUpdated ${fmtIST(Date.now())}`, 4096);
      const contDesc = 'Continued from previous section.';

      const embedsOut = [];
      let curFields = [];
      let isFirstEmbed = true;
      const makeTitle = (first) => truncate(first ? baseTitle : contTitle, 256);
      const makeDesc = (first) => (first ? baseDesc : contDesc);
      let curChars = makeTitle(true).length + makeDesc(true).length + NOTE.length;

      for (const f of fields) {
        const fChars = f.name.length + f.value.length;
        if (curFields.length >= 25 || (curFields.length > 0 && curChars + fChars > EMBED_CHAR_BUDGET)) {
          embedsOut.push(embed({
            title: makeTitle(isFirstEmbed),
            color: BRAND.accent,
            description: makeDesc(isFirstEmbed),
            fields: curFields,
            footer: NOTE,
          }));
          isFirstEmbed = false;
          curFields = [];
          curChars = makeTitle(false).length + makeDesc(false).length + NOTE.length;
        }
        curFields.push(f);
        curChars += fChars;
      }
      if (curFields.length > 0 || embedsOut.length === 0) {
        embedsOut.push(embed({
          title: makeTitle(isFirstEmbed),
          color: BRAND.accent,
          description: makeDesc(isFirstEmbed),
          fields: curFields,
          footer: NOTE,
        }));
      }

      // Group embeds into Discord messages (<= 10 embeds & <= 5400 total chars across all embeds per message).
      const embedSize = (e) => {
        const d = e.toJSON ? e.toJSON() : e;
        return (d.title?.length || 0) + (d.description?.length || 0) + (d.footer?.text?.length || 0)
          + (d.fields || []).reduce((sum, fl) => sum + fl.name.length + fl.value.length, 0);
      };
      const messagesOut = [];
      let msgEmbeds = [];
      let msgChars = 0;
      for (const e of embedsOut) {
        const sz = embedSize(e);
        if (msgEmbeds.length >= 10 || (msgEmbeds.length > 0 && msgChars + sz > EMBED_CHAR_BUDGET)) {
          messagesOut.push({ embeds: msgEmbeds, allowedMentions: { parse: [] } });
          msgEmbeds = [];
          msgChars = 0;
        }
        msgEmbeds.push(e);
        msgChars += sz;
      }
      if (msgEmbeds.length) messagesOut.push({ embeds: msgEmbeds, allowedMentions: { parse: [] } });
      return messagesOut;
    }

    // Only when no PMs exist: server-wide fallback ranking
    const ranked = members.filter((m) => cals.has(m.id)).map((m) => ({ m, n: this.windowTotal(cals.get(m.id), days), src: cals.get(m.id).source }))
      .sort((a, b) => b.n - a.n).slice(0, 15);
    const max = ranked[0]?.n || 0;
    const lines = ranked.map((r, i) => `**${i + 1}.** <@${r.m.id}> — ${r.n} \`${bar(r.n, max, 10)}\``);
    return [{ embeds: [embed({ title: `CONTRIBUTION LEADERBOARD — LAST ${days} DAYS`, color: BRAND.accent, description: truncate(lines.join('\n') || 'No linked GitHub activity yet.', 3800) + `\n\nUpdated ${fmtIST(Date.now())}`, footer: NOTE })], allowedMentions: { parse: [] } }];
  }

  leaderboardPayload(cals, members, names, days, opts = {}) {
    return this.leaderboardPayloads(cals, members, names, days, opts)[0];
  }

  async serverActivityPayload(snaps, aiLine) {
    const rows = snaps.map((d) => ({ d, s: Activity.summarize(d) }));
    const max = Math.max(1, ...rows.filter((r) => r.s.ok).map((r) => r.s.commits7));
    const fields = rows.map(({ d, s }) => ({ name: d.pmName, value: s.ok ? `\`${bar(s.commits7, max)}\` ${s.commits7} commits (7d)\nPRs merged (7d): ${s.prsMerged7} | open: ${s.prsOpen} | active branches: ${s.activeBranches7}` : `Monitoring unavailable: ${s.error}` }));
    const total = rows.reduce((a, r) => a + (r.s.ok ? r.s.commits7 : 0), 0);
    const e = embed({ title: 'SERVER ACTIVITY', color: BRAND.accent, description: `${snaps.length} PM team${snaps.length === 1 ? '' : 's'} — ${total} commits across all monitored repositories in the last 7 days.${aiLine ? `\n\n${aiLine}` : ''}\n\nUpdated ${fmtIST(Date.now())}`, fields: fields.slice(0, 24), footer: NOTE });
    return { embeds: [e] };
  }

  async pmActivityPayload(pm, data, members, aiLine) {
    const s = Activity.summarize(data);
    const rep = this.reportStatus.get(pm.id) || (await this.c.store.get('reportStatus', pm.id));
    if (!s.ok) {
      if (!pm.repo) return pmGithubActivityIntroPayload(pm, this.c.cfg?.github);
      return {
        embeds: [embed({
          title: `GITHUB ACTIVITY — ${pm.name}`,
          color: BRAND.color,
          description: `Repository: [${pm.repo.owner}/${pm.repo.name}](${pm.repo.url || `https://github.com/${pm.repo.owner}/${pm.repo.name}`})\n\n⚠️ Activity collection status: **${s.error}**\n\n` +
            '• The bot attempted to collect commits and PRs for this repository.\n' +
            '• Ensure the IPDC GitHub App has read permissions (Contents, Metadata, Pull Requests) on this repository.\n' +
            '• Refreshed daily at 9:00 PM IST or manually by clicking **REFRESH ACTIVITY** in the PM Control Panel.',
          footer: NOTE,
        })],
      };
    }
    const top = [...s.perMember.values()].sort((a, b) => b.commits7 - a.commits7).slice(0, 8)
      .map((m) => `${m.userId ? `<@${m.userId}>` : m.login} — ${m.commits7} (7d)`);
    const recent = data.commits.slice(0, 6).map((c) => `[\`${c.sha.slice(0, 7)}\`](${c.url}) ${truncate(c.message, 70)}`);
    const e = embed({ title: `GITHUB ACTIVITY — ${pm.name}`, color: BRAND.accent, description: `Repository: [${data.repo}](https://github.com/${data.repo})${aiLine ? `\n\n${aiLine}` : ''}`, footer: NOTE, fields: [
      { name: 'Commits', value: `24h: ${s.commits24}\n7d: ${s.commits7}`, inline: true }, { name: 'Pull Requests', value: `Open: ${s.prsOpen}\nMerged (7d): ${s.prsMerged7}`, inline: true }, { name: 'Branches', value: `Total: ${s.branches}\nActive (7d): ${s.activeBranches7}`, inline: true },
      { name: 'Contributors (7 days)', value: top.join('\n') || 'No commits in the last 7 days.' }, { name: 'Latest Commits', value: recent.join('\n') || 'None' },
      { name: 'Daily Report', value: rep ? `${rep.status.toUpperCase()} — ${fmtIST(rep.at)}${rep.error ? `\n${truncate(rep.error, 120)}` : ''}` : 'Sent daily at 9:00 PM IST' },
    ] });
    e.setTimestamp();
    return { embeds: [e], allowedMentions: { parse: [] } };
  }

  async monitoringPayloads(snaps, cals) {
    const pms = await this.c.state.pms(); const settings = await this.c.state.settings();
    const [reqs, tickets] = await Promise.all([this.c.store.list('requests'), this.c.store.list('tickets')]);
    const embeds = [];
    for (const pm of pms) {
      const d = snaps.find((x) => x.pmId === pm.id) || { ok: false, error: 'not collected yet', commits: [] };
      const members = await this.c.state.membersOfPm(pm.id); const s = Activity.summarize(d);
      const last = d.ok ? Activity.lastActivity(d) : new Map();
      const inactive = members.filter((m) => this.isInactive(m, last, cals, settings.inactivityDays));
      embeds.push(embed({ title: `PM TEAM — ${pm.name}`, footer: NOTE, fields: [
        { name: 'PM', value: `<@${pm.discordUserId}>`, inline: true }, { name: 'Members', value: String(members.length), inline: true }, { name: 'Repository', value: d.repo ? `[${d.repo}](https://github.com/${d.repo})` : 'not set', inline: true },
        { name: 'Activity', value: s.ok ? `Commits 24h/7d: ${s.commits24}/${s.commits7}\nBranches: ${s.branches} (${s.activeBranches7} active)\nPRs open/merged 7d: ${s.prsOpen}/${s.prsMerged7}` : `Unavailable: ${s.error}` },
        { name: `Inactive > ${settings.inactivityDays} days (${inactive.length})`, value: truncate(inactive.map((m) => `<@${m.id}>`).join(' ') || 'None', 900) },
        { name: 'Pending', value: `Applications: ${reqs.filter((r) => r.status === 'pending' && r.pmId === pm.id).length}`, inline: true },
      ] }));
    }
    const g = embed({ title: 'SERVER MONITORING — HEALTH', color: BRAND.accent, description: `Updated ${fmtIST(Date.now())}`, fields: [
      { name: 'Pending Requests', value: String(reqs.filter((r) => r.status === 'pending').length), inline: true }, { name: 'Open Tickets', value: String(tickets.filter((t) => t.status !== 'closed').length), inline: true },
      { name: 'Linked GitHub Members', value: String(cals.size), inline: true }, { name: 'Health', value: this.c.health.snapshot() },
    ], footer: 'Privileged view: IPDC GRID only' });
    return [g, ...embeds];
  }

  isInactive(member, lastByUser, cals, days) {
    if (!member.github?.username) return false;
    let last = lastByUser.get(member.id) || 0;
    const cal = cals.get(member.id);
    if (cal) for (const d of cal.counts.keys()) last = Math.max(last, new Date(`${d}T12:00:00Z`).getTime());
    const since = member.approvedAt || 0;
    return Date.now() - Math.max(last, since) > days * DAY;
  }

  // ------------------------------------------------------------------ publishing
  async aiLine(key, data) {
    try {
      const s = Activity.summarize(data); if (!s.ok || !s.commits7) return null;
      const dayKey = `${key}:${dayKeyIST()}`;
      const cached = await this.c.store.get('aiSummaries', dayKey.replace(/[:/]/g, '_')); if (cached) return cached.text;
      const r = await this.c.ai.summarizeActivity({ repo: data.repo, days: 7, commits: s.commits7, prs: s.prs7, subjects: Activity.within(data.commits, 'date', 7 * DAY).map((c) => c.message) });
      if (!r.text) return null;
      const text = truncate(r.text, 600); await this.c.store.set('aiSummaries', dayKey.replace(/[:/]/g, '_'), { text, provider: r.provider, at: Date.now() }); return text;
    } catch (e) { log.warn('ai line failed', e); return null; }
  }

  async publish(snaps, cals, { pmIds, monthlyData = null, now = new Date() } = {}) {
    const { messages, state } = this.c; const members = (await state.members()).filter((m) => m.github?.username && m.status === 'approved');
    const s = await state.settings(); const names = await this.names(members.map((m) => m.id));
    if (!pmIds) {
      const pmsAll = await state.pms();
      const monthsToRender = monthlyData || [{ month: monthKeyIST(now), completed: false, publishedFinal: false, updatedAt: Date.now(), cals }];
      await messages.ensure('dash:heatmap', 'ch:github-contributions', this.heatmapOverviewPayload(monthsToRender, members));
      for (const mData of monthsToRender) {
        const payloads = await this.monthlyHeatmapPayloads(mData.month, mData.cals, members, { completed: mData.completed, updatedAt: mData.updatedAt, now });
        for (let p = 0; p < payloads.length; p++) {
          const msgKey = p === 0 ? `dash:heatmap:${mData.month}` : `dash:heatmap:${mData.month}:p${p + 1}`;
          const reg = await this.c.store.get('registry', `msg:${msgKey}`);
          const allowRefresh = !mData.publishedFinal || !reg;
          await messages.ensure(msgKey, 'ch:github-contributions', payloads[p], { refresh: allowRefresh });
        }
        if (!mData.publishedFinal && typeof messages.retireOverflow === 'function') {
          await messages.retireOverflow(`dash:heatmap:${mData.month}`, payloads.length, 'ch:github-contributions');
        }
        if (mData.completed && !mData.publishedFinal) {
          await this.markMonthPublishedFinal(mData.month);
          mData.publishedFinal = true;
        }
      }
      await this._publishLeaderboard(cals, members, names, s.leaderboardDays, pmsAll, snaps);
    }
    const ai = snaps.length ? await this.aiLine('server', { ok: true, repo: 'all PM repositories', commits: snaps.flatMap((d) => (d.ok ? d.commits : [])), pulls: snaps.flatMap((d) => (d.ok ? d.pulls : [])) }) : null;
    await messages.ensure('dash:server-activity', 'ch:server-activity', await this.serverActivityPayload(snaps, ai));
    const pms = await state.pms();
    for (const pm of pms.filter((p) => !pmIds || pmIds.includes(p.id))) {
      const d = snaps.find((x) => x.pmId === pm.id); if (!d) continue;
      const line = await this.aiLine(`pm_${pm.id}`, d);
      await messages.ensure(`pm:${pm.id}:dash`, KEYS.pmActivity(pm.id), await this.pmActivityPayload(pm, d, members, line));
    }
    const embeds = await this.monitoringPayloads(snaps, cals);
    for (let i = 0, n = 0; i < Math.max(embeds.length, (await this.monitoringMsgCount())); i += 10, n++) {
      const chunk = embeds.slice(i, i + 10);
      await messages.ensure(`dash:monitoring:${n}`, 'ch:server-monitoring', { embeds: chunk.length ? chunk : [embed({ title: 'SERVER MONITORING', description: 'No additional data.' })], allowedMentions: { parse: [] } });
    }
    await this.c.store.set('config', 'monitoringCount', { n: Math.ceil(embeds.length / 10) });
  }
  async monitoringMsgCount() { return ((await this.c.store.get('config', 'monitoringCount'))?.n || 0) * 10; }

  // ------------------------------------------------------------------ orchestration
  async refreshAll({ scheduled = false } = {}) {
    if (this.running) {
      if (scheduled && !this._runningScheduled) this._pendingScheduled = true;
      return this.running;
    }
    this._runningScheduled = scheduled;
    this.running = this._refreshAll(scheduled).finally(() => {
      const followUp = this._pendingScheduled;
      this._pendingScheduled = false;
      this._runningScheduled = false;
      this.running = null;
      if (followUp) {
        this.refreshAll({ scheduled: true }).catch((e) => log.error('deferred scheduled refresh failed', e));
      }
    });
    return this.running;
  }

  async _refreshAll(scheduled) {
    const t0 = Date.now();
    try {
      const { state, store } = this.c; const s = await state.settings();
      const members = (await state.members()).filter((m) => m.github?.username && m.status === 'approved');
      const snaps = await this.c.activity.collectAll();
      const now = new Date();
      const monthlyData = await this.syncMonthlyCalendars(members, { now });
      const cals = mergeMonthlyCals(monthlyData);
      await this.publish(snaps, cals, { monthlyData, now });
      if (scheduled) {
        await this.inactivityAlerts(snaps, cals, s);
        await this.c.reports.runAll(snaps);
        await store.set('jobs', 'daily', { lastRunAt: Date.now(), scheduled: true, ms: Date.now() - t0 });
      }
      this.lastRun = Date.now(); this.c.health.record('job:refresh', true, `${Math.round((Date.now() - t0) / 1000)}s`);
      log.info(`refresh complete (${scheduled ? 'scheduled' : 'dashboard'}) in ${Date.now() - t0}ms (${snaps.length} PMs, ${members.length} members)`);
    } catch (e) { this.c.health.record('job:refresh', false, e.message); log.error('refresh failed', e); throw e; }
  }

  async _publishLeaderboard(cals, members, names, days, pms, snaps) {
    const { messages } = this.c;
    const lbPayloads = this.leaderboardPayloads(cals, members, names, days, { pms, snaps });
    for (let p = 0; p < lbPayloads.length; p++) {
      const lbKey = p === 0 ? 'dash:leaderboard' : `dash:leaderboard:p${p + 1}`;
      await messages.ensure(lbKey, 'ch:contribution-leaderboard', lbPayloads[p]);
    }
    if (typeof messages.retireOverflow === 'function') {
      await messages.retireOverflow('dash:leaderboard', lbPayloads.length, 'ch:contribution-leaderboard');
    }
  }

  async refreshPm(pmId) {
    const pm = await this.c.state.getPm(pmId); if (!pm) return;
    const d = await this.c.activity.collectPm(pm);
    const { cals } = await this.loadStats();
    const snaps = [...this.c.activity.snapshot.values()];
    await this.publish(snaps, cals, { pmIds: [pmId] });
    const pmsAll = await this.c.state.pms();
    if (pmsAll.length > 0 && pmsAll.every((p) => snaps.some((x) => x.pmId === p.id))) {
      const members = (await this.c.state.members()).filter((m) => m.github?.username && m.status === 'approved');
      const s = await this.c.state.settings();
      const names = await this.names(members.map((m) => m.id));
      await this._publishLeaderboard(cals, members, names, s.leaderboardDays, pmsAll, snaps);
    }
    return d;
  }

  /** Webhook-driven near-live refresh, debounced per PM. */
  scheduleRefreshPm(pmId, ms = 20_000) {
    clearTimeout(this.debounce.get(pmId));
    this.debounce.set(pmId, setTimeout(() => this.refreshPm(pmId).catch((e) => log.warn('webhook refresh failed', e)), ms));
  }

  /** Alerts go to the PM's private control channel (never public) and only when the set changes. */
  async inactivityAlerts(snaps, cals, settings) {
    for (const pm of await this.c.state.pms()) {
      const d = snaps.find((x) => x.pmId === pm.id); if (!d?.ok) continue;
      const members = await this.c.state.membersOfPm(pm.id); const last = Activity.lastActivity(d);
      const inactive = members.filter((m) => this.isInactive(m, last, cals, settings.inactivityDays)).map((m) => m.id);
      const prev = (await this.c.store.get('alerts', pm.id)) || { ids: [], at: 0 };
      const fresh = inactive.filter((id) => !prev.ids.includes(id));
      if (!inactive.length) { if (prev.ids.length) await this.c.store.set('alerts', pm.id, { ids: [], at: Date.now() }); continue; }
      if (!fresh.length && Date.now() - prev.at < 7 * DAY) continue;
      const ch = await this.c.messages.channelFor(KEYS.pmControl(pm.id));
      if (!ch) { log.warn(`inactivity alert channel unavailable for PM ${pm.name}`); continue; }
      try {
        await ch.send({ embeds: [embed({ title: 'INACTIVITY NOTICE', description: `No GitHub activity from these team members in the last ${settings.inactivityDays} days:\n${inactive.map((id) => `<@${id}>`).join(' ')}\n\nThis is a private check-in prompt for the PM, not a performance judgement. Members may be working offline, on other branches, or on non-code tasks.`, footer: NOTE })], allowedMentions: { users: [pm.discordUserId] } });
        await this.c.store.set('alerts', pm.id, { ids: inactive, at: Date.now() });
        await this.c.audit.log({ action: 'monitoring.inactivity_alert', details: { pmId: pm.id, count: inactive.length } });
      } catch (e) {
        log.warn(`alert post failed for PM ${pm.name}`, e);
      }
    }
  }
}
