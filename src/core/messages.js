import { createLogger } from '../utils/logger.js';
import { sha } from '../utils/misc.js';

const log = createLogger('messages');
const unknown = (e) => e?.code === 10008 || e?.code === 10003 || e?.status === 404;

// Long-lived messages (panels, heatmap, dashboards): IDs are persisted and the SAME message is
// edited in place. A message is only created when it genuinely does not exist.
export class Messages {
  constructor({ client, store, cfg, reconciler }) { this.client = client; this.store = store; this.cfg = cfg; this.reconciler = reconciler; this.locks = new Map(); }
  get guild() { return this.client.guilds.cache.get(this.cfg.discord.guildId); }

  async channelFor(channelKey) {
    const id = await this.reconciler.getObjectId(channelKey);
    if (!id) return null;
    try { return await this.guild.channels.fetch(id); } catch { return null; }
  }

  static tag(payload, key) {
    const embeds = payload.embeds || [];
    if (!embeds.length) return payload;
    const last = embeds[embeds.length - 1];
    const cur = last.data?.footer?.text || '';
    last.setFooter({ text: `${cur ? `${cur} · ` : ''}ref:${key}`.slice(0, 2048) });
    return payload;
  }

  _matchesTag(msg, key) {
    if (!msg || msg.author?.id !== this.client.user?.id) return false;
    const suffix = `ref:${key}`;
    return Boolean(msg.embeds?.some((e) => {
      const text = e.footer?.text || e.data?.footer?.text || '';
      return text === suffix || text.endsWith(` · ${suffix}`);
    }));
  }

  async _findTagged(channel, key, maxPages = 10) {
    let before;
    for (let page = 0; page < maxPages; page++) {
      const batch = await channel.messages.fetch(before ? { limit: 100, before } : { limit: 100 });
      if (!batch) return null;
      const found = typeof batch.find === 'function' ? batch.find((m) => this._matchesTag(m, key)) : null;
      if (found) return found;
      const size = typeof batch.size === 'number' ? batch.size : Array.isArray(batch) ? batch.length : 0;
      if (size < 100) break;
      const last = typeof batch.last === 'function'
        ? batch.last()
        : Array.isArray(batch)
          ? batch[batch.length - 1]
          : null;
      if (!last?.id || last.id === before) break;
      before = last.id;
    }
    return null;
  }

  async retireOverflow(baseKey, keepCount, channelKey) {
    const rows = await this.store.list('registry');
    const escaped = baseKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^msg:${escaped}:p(\\d+)$`);
    const obsolete = rows
      .map((r) => ({ row: r, m: re.exec(r.key) }))
      .filter((x) => x.m && Number(x.m[1]) > keepCount)
      .sort((a, b) => Number(a.m[1]) - Number(b.m[1]));
    if (!obsolete.length) return 0;
    const channel = await this.channelFor(channelKey);
    if (!channel) {
      log.warn(`channel ${channelKey} unavailable while retiring ${baseKey} overflow`);
      return 0;
    }
    let retired = 0;
    for (const { row: reg } of obsolete) {
      try {
        if (reg.messageId) {
          try {
            const old = await channel.messages.fetch(reg.messageId);
            await old?.delete?.();
          } catch (e) {
            if (!unknown(e)) throw e;
          }
        }
        await this.store.delete('registry', reg.key);
        retired++;
      } catch (e) {
        log.warn(`failed to retire overflow message ${reg.key}: ${e.message}`);
      }
    }
    return retired;
  }

  hashOf(payload) {
    return sha(JSON.stringify({
      e: (payload.embeds || []).map((e) => (e.toJSON ? e.toJSON() : e)),
      c: (payload.components || []).map((c) => (c.toJSON ? c.toJSON() : c)),
      f: (payload.files || []).map((f) => f.name),
      x: payload.hashExtra || '',
    }));
  }

  /** Serialize per key so concurrent callers cannot create two copies. */
  async ensure(key, channelKey, payload, { refresh = true } = {}) {
    const prev = this.locks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => this._ensure(key, channelKey, payload, refresh));
    this.locks.set(key, run);
    return run;
  }

  async _ensure(key, channelKey, payload, refresh) {
    const channel = await this.channelFor(channelKey);
    if (!channel) { log.warn(`channel ${channelKey} unavailable for message ${key}`); return null; }
    Messages.tag(payload, key);
    const hash = this.hashOf(payload);
    const reg = await this.store.get('registry', `msg:${key}`);
    let msg = null;
    if (reg?.messageId && reg.channelId === channel.id) {
      try { msg = await channel.messages.fetch(reg.messageId); } catch (e) { if (!unknown(e)) throw e; }
    }
    if (!msg) { // search before creating: adopt an existing tagged bot message across history pages
      try {
        msg = await this._findTagged(channel, key);
      } catch (e) { log.warn('adopt search failed', e); }
    }
    if (msg) {
      if (refresh && (!reg || reg.hash !== hash)) {
        await msg.edit({ ...payload, attachments: [] });
      }
      await this.store.set('registry', `msg:${key}`, { key: `msg:${key}`, type: 'message', channelId: channel.id, messageId: msg.id, hash: refresh ? hash : reg?.hash ?? hash, updatedAt: Date.now() });
      return msg;
    }
    msg = await channel.send(payload);
    await this.store.set('registry', `msg:${key}`, { key: `msg:${key}`, type: 'message', channelId: channel.id, messageId: msg.id, hash, updatedAt: Date.now() });
    log.info(`created long-lived message ${key}`);
    return msg;
  }
}
