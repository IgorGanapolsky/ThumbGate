// Spend-guarded access to Nebius Token Factory (OpenAI-compatible). Igor's promo credit is $25 and Nebius has no
// hard spending cap (a budget only alerts, and a negative balance is charged to the card on file), so every call
// goes through a ledger kept in Netlify Blobs: reserve a worst-case cost first, refuse when the total or the daily
// cap would be crossed, then settle with the real token counts. The key lives in the Netlify env var NEBIUS_API_KEY.

export const NEBIUS_URL = 'https://api.tokenfactory.us-north1.nebius.com/v1/chat/completions';
export const DEFAULT_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash-1017';
// Cheap models only. Slugs come from the Token Factory rate-limits page.
export const ALLOWED_MODELS = new Set([
  'deepseek-ai/DeepSeek-V4.1-Flash-1017',
  'nvidia/Nemotron-3_5-Lightning',
  'nvidia/Nemotron-3-Ultra-550b-a55b',
  'zai-org/GLM-5.3-Flash',
]);
// Priced above every listed model (GLM-5.4 is $1.40 in / $4.40 out) so the ledger over-counts, never under-counts.
export const IN_USD_PER_M = 1.5;
export const OUT_USD_PER_M = 5;
export const DEFAULT_TOTAL_CAP_USD = 12; // well under the $25 credit, which also leaves room for reporting lag
export const DEFAULT_DAY_CAP_USD = 2;
export const MAX_OUT_TOKENS = 4096;
export const MAX_CALL_USD = 0.4;
const KEYS = ['model', 'messages', 'max_tokens', 'temperature', 'top_p', 'tools', 'tool_choice', 'response_format', 'stop'];

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
export const caps = (env = process.env) => ({
  total: num(env.NEBIUS_TOTAL_CAP_USD, DEFAULT_TOTAL_CAP_USD),
  day: num(env.NEBIUS_DAY_CAP_USD, DEFAULT_DAY_CAP_USD),
});
// Listed Token Factory price per 1M tokens (in/out) times 1.25 for DeepSeek V4.1 Flash ($0.60 / $2.40). Every other model keeps the
// flat conservative price above, which is higher than any listed price, so the ledger never under-counts real spend.
const MODEL_USD_PER_M = { 'deepseek-ai/DeepSeek-V4.1-Flash-1017': [0.75, 3] };
// Cached prompt tokens bill at a fraction of the input price (DeepSeek lists $0.012 per 1M); the ledger charges 5x that, never below.
const CACHED_USD_PER_M = { 'deepseek-ai/DeepSeek-V4.1-Flash-1017': 0.06 };
export const costUsd = (inTok, outTok, model, cachedTok = 0) => {
  const [i, o] = MODEL_USD_PER_M[model] || [IN_USD_PER_M, OUT_USD_PER_M];
  const c = CACHED_USD_PER_M[model];
  const cached = c === undefined ? 0 : Math.min(Math.max(0, cachedTok), inTok);
  return ((inTok - cached) * i + cached * (c || 0) + outTok * o) / 1e6;
};
// A call killed mid-flight (function timeout) never settles. Its reservation is kept for this long, then trimmed to a
// share of the worst case, so a few timeouts cannot lock the day out while real spend stays tiny.
export const PENDING_TTL_MS = 10 * 60 * 1000;
export const PENDING_KEEP = 0.3;
export const dayOf = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

export function redactDeep(value) {
  if (typeof value === 'string') {
    return value
      .replace(/\b(nvapi|sk-or-v1|sk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}/g, '[REDACTED]')
      .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}/g, 'Bearer [REDACTED]');
  }
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  return value;
}

// Pure request shaping: allowlist the fields, force non-streaming, clamp max_tokens, estimate the worst-case cost.
export function prepare(payload) {
  const body = {};
  for (const k of KEYS) if (payload && payload[k] !== undefined) body[k] = payload[k];
  body.model = body.model || DEFAULT_MODEL;
  if (!ALLOWED_MODELS.has(body.model)) return { error: `model not allowed; use one of ${[...ALLOWED_MODELS].join(', ')}`, status: 400 };
  if (!Array.isArray(body.messages) || !body.messages.length) return { error: 'messages required', status: 400 };
  body.max_tokens = Math.min(num(body.max_tokens, MAX_OUT_TOKENS), MAX_OUT_TOKENS);
  body.stream = false;
  const clean = redactDeep(body);
  // Upper bound for every billable input field (messages, tools, response_format, stop): one token per UTF-8 byte.
  const inTok = Buffer.byteLength(JSON.stringify(clean), 'utf8');
  const reserve = costUsd(inTok, clean.max_tokens, clean.model);
  if (reserve > MAX_CALL_USD) return { error: `request too large (worst case $${reserve.toFixed(2)})`, status: 413 };
  return { body: clean, reserve };
}

const fresh = (cur, now) => {
  const day = dayOf(now);
  const out = { total: Number(cur && cur.total) || 0, day, dayTotal: cur && cur.day === day ? Number(cur.dayTotal) || 0 : 0, pending: {} };
  const sameDay = cur && cur.day === day;
  for (const [id, p] of Object.entries((cur && cur.pending) || {})) {
    if (now - p.ts < PENDING_TTL_MS) { out.pending[id] = p; continue; }
    const drop = p.usd * (1 - PENDING_KEEP);
    out.total = Math.max(0, out.total - drop);
    if (sameDay) out.dayTotal = Math.max(0, out.dayTotal - drop);
  }
  return out;
};

// Atomic read-modify-write on the ledger: compare-and-swap on the blob's ETag, retried on conflict. Two overlapping
// invocations can never both pass a cap check from the same stale ledger. `fn(ledger)` returns the new ledger, or
// null to leave it untouched (a refusal). Fails closed (throws) if it cannot commit after several tries.
async function mutate(store, now, fn) {
  for (let i = 0; i < 12; i += 1) {
    const entry = await store.getWithMetadata('spend-v2', { type: 'json', consistency: 'strong' });
    const before = fresh(entry && entry.data, now);
    const after = fn({ ...before });
    if (after === null) return { ledger: before, committed: false };
    const w = entry && entry.etag
      ? await store.setJSON('spend-v2', after, { onlyIfMatch: entry.etag })
      : await store.setJSON('spend-v2', after, { onlyIfNew: true });
    if (w && w.modified) return { ledger: after, committed: true };
    await new Promise((r) => setTimeout(r, 15 + Math.random() * 60));
  }
  throw new Error('nebius ledger busy');
}

// Take the worst-case cost up front. Returns {ok:false} when a cap would be crossed.
export async function reserve(store, usd, env = process.env, now = Date.now()) {
  const c = caps(env);
  const id = `${now}-${Math.random().toString(36).slice(2, 8)}`;
  let reason = '';
  const { ledger, committed } = await mutate(store, now, (l) => {
    if (l.total + usd > c.total) { reason = 'total cap'; return null; }
    if (l.dayTotal + usd > c.day) { reason = 'daily cap'; return null; }
    l.total += usd;
    l.dayTotal += usd;
    l.pending = { ...l.pending, [id]: { usd, ts: now } };
    return l;
  });
  return committed ? { ok: true, ledger, caps: c, id } : { ok: false, reason, ledger, caps: c };
}

// Replace the reservation with the real cost. Never goes below zero.
export async function settle(store, reserved, actual, now = Date.now(), id) {
  const { ledger } = await mutate(store, now, (l) => {
    // A reservation already trimmed after its TTL only owes the trimmed share.
    const held = id && !l.pending[id] ? reserved * PENDING_KEEP : reserved;
    if (id) { const { [id]: _gone, ...rest } = l.pending; l.pending = rest; }
    l.total = Math.max(0, l.total - held + actual);
    l.dayTotal = Math.max(0, l.dayTotal - held + actual);
    return l;
  });
  return ledger;
}

export async function defaultStore() {
  const { getStore } = await import('@netlify/blobs');
  return getStore({ name: 'nebius-ledger', consistency: 'strong' });
}

export async function chat(payload, { key, store, env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  if (!key) return { ok: false, status: 503, error: 'NEBIUS_API_KEY is not set' };
  const prep = prepare(payload);
  if (prep.error) return { ok: false, status: prep.status, error: prep.error };
  const st = store || (await defaultStore());
  const r = await reserve(st, prep.reserve, env, now);
  if (!r.ok) return { ok: false, status: 429, error: `nebius spend guard: ${r.reason} reached`, ledger: r.ledger };
  let res;
  let raw;
  try {
    res = await fetchImpl(NEBIUS_URL, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(prep.body) });
    raw = await res.text();
  } catch {
    // The request may have been billed before the connection failed, so the reservation stays on the ledger.
    return { ok: false, status: 502, error: 'could not reach nebius (reservation kept)' };
  }
  let data = null;
  try { data = JSON.parse(raw); } catch { /* handled below */ }
  const u = data && data.usage;
  const actual = u && Number.isFinite(u.prompt_tokens) ? costUsd(u.prompt_tokens, u.completion_tokens || 0, prep.body && prep.body.model, (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0) : prep.reserve;
  // Refund only when Nebius clearly rejected the request (4xx). A 5xx or an unreadable body may still have been billed.
  const rejected = res.status >= 400 && res.status < 500;
  const ledger = await settle(st, prep.reserve, res.ok ? actual : rejected ? 0 : prep.reserve, now, r.id);
  if (!res.ok || !data) return { ok: false, status: 502, error: `nebius ${res.status}: ${redactDeep(raw).slice(0, 200)}`, ledger };
  return { ok: true, status: 200, data, ledger };
}

export async function status(store, env = process.env, now = Date.now()) {
  const entry = await (store || (await defaultStore())).getWithMetadata('spend-v2', { type: 'json', consistency: 'strong' });
  const l = fresh(entry && entry.data, now);
  return { ...l, caps: caps(env), model_allowlist: [...ALLOWED_MODELS] };
}

// Hermes (and other OpenAI clients) ask for stream:true. The guard always calls Nebius non-streaming so it can bill exactly,
// then replays the finished completion as a minimal SSE stream: one content/tool-call chunk, one finish chunk, [DONE].
export function toSse(data) {
  const choice = (data && data.choices && data.choices[0]) || {};
  const msg = choice.message || {};
  const base = { id: data.id || 'chatcmpl-relay', object: 'chat.completion.chunk', created: data.created || Math.floor(Date.now() / 1000), model: data.model };
  const delta = { role: 'assistant' };
  if (msg.content) delta.content = msg.content;
  if (msg.reasoning_content) delta.reasoning_content = msg.reasoning_content;
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) delta.tool_calls = msg.tool_calls.map((t, index) => ({ index, ...t }));
  const chunks = [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason || 'stop' }], ...(data.usage ? { usage: data.usage } : {}) },
  ];
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}
