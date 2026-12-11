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
export const MAX_CALL_USD = 0.25;
const KEYS = ['model', 'messages', 'max_tokens', 'temperature', 'top_p', 'tools', 'tool_choice', 'response_format', 'stop'];

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
export const caps = (env = process.env) => ({
  total: num(env.NEBIUS_TOTAL_CAP_USD, DEFAULT_TOTAL_CAP_USD),
  day: num(env.NEBIUS_DAY_CAP_USD, DEFAULT_DAY_CAP_USD),
});
export const costUsd = (inTok, outTok) => (inTok * IN_USD_PER_M + outTok * OUT_USD_PER_M) / 1e6;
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
  body.max_tokens = Math.min(num(body.max_tokens, 1024), MAX_OUT_TOKENS);
  body.stream = false;
  const clean = redactDeep(body);
  const inTok = Math.ceil(JSON.stringify(clean.messages).length / 3 + (clean.tools ? JSON.stringify(clean.tools).length / 3 : 0));
  const reserve = costUsd(inTok, clean.max_tokens);
  if (reserve > MAX_CALL_USD) return { error: `request too large (worst case $${reserve.toFixed(2)})`, status: 413 };
  return { body: clean, reserve };
}

async function load(store, now) {
  const cur = (await store.get('spend', { type: 'json', consistency: 'strong' })) || {};
  const day = dayOf(now);
  return { total: Number(cur.total) || 0, day, dayTotal: cur.day === day ? Number(cur.dayTotal) || 0 : 0 };
}
const save = (store, l) => store.setJSON('spend', l);

// Take the worst-case cost up front. Returns {ok:false} when a cap would be crossed.
export async function reserve(store, usd, env = process.env, now = Date.now()) {
  const c = caps(env);
  const l = await load(store, now);
  if (l.total + usd > c.total) return { ok: false, reason: 'total cap', ledger: l, caps: c };
  if (l.dayTotal + usd > c.day) return { ok: false, reason: 'daily cap', ledger: l, caps: c };
  l.total += usd;
  l.dayTotal += usd;
  await save(store, l);
  return { ok: true, ledger: l, caps: c };
}

// Replace the reservation with the real cost (or 0 on failure). Never refunds below zero.
export async function settle(store, reserved, actual, now = Date.now()) {
  const l = await load(store, now);
  l.total = Math.max(0, l.total - reserved + actual);
  l.dayTotal = Math.max(0, l.dayTotal - reserved + actual);
  await save(store, l);
  return l;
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
    await settle(st, prep.reserve, 0, now);
    return { ok: false, status: 502, error: 'could not reach nebius' };
  }
  let data = null;
  try { data = JSON.parse(raw); } catch { /* handled below */ }
  const u = data && data.usage;
  const actual = u && Number.isFinite(u.prompt_tokens) ? costUsd(u.prompt_tokens, u.completion_tokens || 0) : prep.reserve;
  const ledger = await settle(st, prep.reserve, res.ok ? actual : 0, now);
  if (!res.ok || !data) return { ok: false, status: 502, error: `nebius ${res.status}: ${redactDeep(raw).slice(0, 200)}`, ledger };
  return { ok: true, status: 200, data, ledger };
}

export async function status(store, env = process.env, now = Date.now()) {
  const l = await load(store || (await defaultStore()), now);
  return { ...l, caps: caps(env), model_allowlist: [...ALLOWED_MODELS] };
}
