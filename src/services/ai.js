import { createLogger, redact } from '../utils/logger.js';
import { truncate } from '../utils/misc.js';

const log = createLogger('ai');

export const GEMINI_FALLBACK_MODELS = Object.freeze(['gemini-3.5-flash-lite', 'gemini-3.8-flash']);
export const GROQ_FALLBACK_MODELS = Object.freeze(['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant']);

export function normalizeGeminiModel(model) {
  return String(model || '').trim().replace(/^models\//i, '');
}

export function isModelUnavailableError(provider, err) {
  const status = err?.status;
  if (status !== 404 && status !== 400) return false;
  const code = String(err?.providerCode || '');
  const msg = String(err?.providerMessage || '');
  if (provider === 'groq') {
    return code === 'model_not_found'
      || code === 'model_decommissioned'
      || /\bmodel\b.*(?:not found|does not exist|decommissioned|no longer supported|not available)/i.test(msg);
  }
  if (provider === 'gemini') {
    return (code === 'NOT_FOUND' && /\bmodels?\b/i.test(msg))
      || /\bmodels?(?:\/[^\s]+)?\b.*(?:not found|no longer available|not supported for generateContent|deprecated)/i.test(msg);
  }
  return false;
}

/**
 * Gemini primary, Groq immediate failover. Short timeout; no waiting on long retries.
 * Prompts and credentials are never logged; only provider status and sanitized errors are.
 */
export class AiService {
  constructor(cfg, health) { this.cfg = cfg; this.health = health; this.fetch = globalThis.fetch; }

  async _parseError(res) {
    let rawText = '';
    try {
      if (typeof res.text === 'function') rawText = await res.text();
      else if (typeof res.json === 'function') {
        const j = await res.json();
        if (j !== undefined) rawText = JSON.stringify(j);
      }
    } catch { /* ignore body read error */ }

    let parsed = null;
    if (rawText) {
      try { parsed = JSON.parse(rawText); } catch { /* non-JSON body */ }
    }
    const rawCode = parsed?.error?.code ?? parsed?.error?.status ?? parsed?.code ?? null;
    const rawMsg = parsed?.error?.message || parsed?.message || '';
    const sanitizedCode = rawCode !== null && rawCode !== undefined
      ? truncate(redact(String(rawCode)).replace(/\s+/g, ' ').trim(), 60)
      : null;
    const sanitizedMsg = truncate(redact(String(rawMsg || res.statusText || '')).replace(/\s+/g, ' ').trim(), 160);
    const detail = [sanitizedCode, sanitizedMsg].filter(Boolean).join(': ');
    const err = new Error(detail ? `HTTP ${res.status} (${detail})` : `HTTP ${res.status}`);
    err.status = res.status;
    err.providerCode = sanitizedCode;
    err.providerMessage = sanitizedMsg;
    return err;
  }

  async _post(url, init) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), this.cfg.timeoutMs);
    try {
      const res = await this.fetch(url, { ...init, signal: ctl.signal });
      if (!res.ok) throw await this._parseError(res);
      return await res.json();
    } finally { clearTimeout(t); }
  }

  async gemini(prompt, system, model = this.cfg.geminiModel) {
    const cleanModel = normalizeGeminiModel(model) || GEMINI_FALLBACK_MODELS[0];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent`;
    const j = await this._post(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': this.cfg.geminiKey },
      body: JSON.stringify({ systemInstruction: system ? { parts: [{ text: system }] } : undefined, contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3, maxOutputTokens: 400 } }) });
    return j?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  }

  async groq(prompt, system, model = this.cfg.groqModel) {
    const cleanModel = String(model || '').trim() || GROQ_FALLBACK_MODELS[0];
    const j = await this._post('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.cfg.groqKey}` },
      body: JSON.stringify({ model: cleanModel, temperature: 0.3, max_tokens: 400, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }] }) });
    return j?.choices?.[0]?.message?.content || '';
  }

  async _callWithModelFallback(provider, candidates, caller) {
    for (let idx = 0; idx < candidates.length; idx++) {
      const model = candidates[idx];
      try {
        return await caller(model);
      } catch (e) {
        if (idx < candidates.length - 1 && isModelUnavailableError(provider, e)) {
          log.warn(`${provider} model "${model}" unavailable (${e.message}); trying fallback model`);
          continue;
        }
        throw e;
      }
    }
    throw new Error(`No ${provider} model candidates available`);
  }

  /** Returns { text, provider } or { text: null, provider: null } when both fail. */
  async generate(prompt, { system } = {}) {
    const usable = (t) => typeof t === 'string' && t.trim().length >= 10;
    const geminiPrimary = normalizeGeminiModel(this.cfg.geminiModel);
    const geminiModels = [...new Set([geminiPrimary, ...GEMINI_FALLBACK_MODELS].filter(Boolean))];
    const groqPrimary = String(this.cfg.groqModel || '').trim();
    const groqModels = [...new Set([groqPrimary, ...GROQ_FALLBACK_MODELS].filter(Boolean))];

    try {
      const t = await this._callWithModelFallback('gemini', geminiModels, (m) => this.gemini(prompt, system, m));
      if (usable(t)) { this.health?.record('ai:gemini', true); return { text: t.trim(), provider: 'gemini' }; }
      throw new Error('unusable output');
    } catch (e) {
      this.health?.record('ai:gemini', false, e.name === 'AbortError' ? 'timeout' : e.message);
      log.warn(`Gemini failed (${e.name === 'AbortError' ? 'timeout' : e.message}); failing over to Groq`);
    }
    try {
      const t = await this._callWithModelFallback('groq', groqModels, (m) => this.groq(prompt, system, m));
      if (usable(t)) { this.health?.record('ai:groq', true); return { text: t.trim(), provider: 'groq' }; }
      throw new Error('unusable output');
    } catch (e) {
      this.health?.record('ai:groq', false, e.name === 'AbortError' ? 'timeout' : e.message);
      log.warn(`Groq failed (${e.name === 'AbortError' ? 'timeout' : e.message})`);
      return { text: null, provider: null };
    }
  }

  /** Neutral activity summary from aggregate counts and commit subjects only (no member identities). */
  async summarizeActivity({ repo, days, commits, prs, subjects }) {
    const system = 'You write brief, neutral engineering activity summaries for a student project team. Do not rank, score or judge individuals. Two or three plain sentences. No emojis.';
    const prompt = `Repository ${repo}, last ${days} day(s): ${commits} commits, ${prs} pull requests.\nCommit subjects:\n${subjects.slice(0, 40).map((s) => `- ${s}`).join('\n')}\nSummarize the themes of the work.`;
    return this.generate(prompt, { system });
  }
}
