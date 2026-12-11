// Shared helpers for the Slack and MCP front doors to NVIDIA Nemotron (free models only).
// The key lives in the Netlify env var OPENROUTER_API_KEY, never in the repo.

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const DEFAULT_MODEL = 'nvidia/nemotron-3.5-lightning:free';
// Only NVIDIA models that OpenRouter lists as free: a paid slug would bill the owner.
export const FREE_MODEL = /^nvidia\/[A-Za-z0-9._-]+:free$/;
export const MAX_PROMPT = 4000;
export const MAX_TOKENS = 700;

export function redact(text) {
  return String(text)
    .replace(/\b(nvapi|sk-or-v1|sk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}/g, 'Bearer [REDACTED]');
}

// One JSON line per attempt (ok, denied, rate limited, failed) in the Netlify function log, so
// every call to the Nemotron front doors is countable. The prompt itself is never logged.
export function logAttempt(surface, outcome, extra = {}) {
  console.log(JSON.stringify({ kpi: 'tool_attempt', tool: 'ask_nemotron', surface, outcome, at: new Date().toISOString(), ...extra }));
}

// Best-effort sliding window per function instance; OpenRouter's own free limits are the hard stop.
export function makeLimiter(max = 20, windowMs = 60_000) {
  const hits = [];
  return (now = Date.now()) => {
    while (hits.length && now - hits[0] > windowMs) hits.shift();
    if (hits.length >= max) return false;
    hits.push(now);
    return true;
  };
}

export async function askFree({ prompt, model, key, fetchImpl = fetch }) {
  const text = String(prompt || '').trim();
  if (!text) return { ok: false, status: 400, error: 'empty prompt' };
  if (text.length > MAX_PROMPT) return { ok: false, status: 400, error: `prompt over ${MAX_PROMPT} characters` };
  const chosen = model || DEFAULT_MODEL;
  if (!FREE_MODEL.test(chosen)) return { ok: false, status: 400, error: 'only free NVIDIA models (nvidia/<name>:free) are allowed' };
  if (!key) return { ok: false, status: 503, error: 'OPENROUTER_API_KEY is not set' };
  let res;
  let raw;
  try {
    res = await fetchImpl(OPENROUTER_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: chosen, messages: [{ role: 'user', content: redact(text) }], max_tokens: MAX_TOKENS }),
    });
    raw = await res.text();
  } catch {
    return { ok: false, status: 502, error: 'could not reach openrouter' };
  }
  if (!res.ok) return { ok: false, status: 502, error: `openrouter ${res.status}: ${redact(raw).slice(0, 200)}` };
  let reply = '';
  try {
    reply = JSON.parse(raw).choices?.[0]?.message?.content || '';
  } catch {
    return { ok: false, status: 502, error: 'openrouter returned non-JSON' };
  }
  return { ok: true, model: chosen, reply: String(reply).trim() };
}

// When OpenRouter's free cap (50 requests a day without credits) or an outage refuses the call, answer from Nebius
// instead. Same spend guard as /hooks/nebius: the ledger refuses once the caps are reached.
export const NEBIUS_FALLBACK_MODEL = 'nvidia/Nemotron-3_5-Lightning';

export async function askFreeThenNebius({ prompt, model, key, nebiusKey, nebiusChat, fetchImpl = fetch }) {
  const out = await askFree({ prompt, model, key, fetchImpl });
  if (out.ok || out.status === 400 || !nebiusKey) return out;
  const impl = nebiusChat || (await import('./nebius.mjs')).chat;
  const alt = await impl(
    { model: NEBIUS_FALLBACK_MODEL, messages: [{ role: 'user', content: redact(String(prompt || '').trim()) }], max_tokens: MAX_TOKENS },
    { key: nebiusKey, fetchImpl },
  );
  if (!alt.ok) return out;
  return { ok: true, model: `nebius:${NEBIUS_FALLBACK_MODEL}`, reply: String(alt.data.choices?.[0]?.message?.content || '').trim() };
}
