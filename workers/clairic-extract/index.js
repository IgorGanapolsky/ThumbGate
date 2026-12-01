// thumbgate-clairic: turns a thumbs-down written in prose into typed lesson fields with Cloudflare's
// Clairic extraction model (Workers AI). Clairic answers each field with a value, a confidence, p_null
// (the chance the input does not say), and for text the character span it read the value from, so the
// caller can keep only answers that are literally in the feedback.
//
// POST /extract  { "text": "<feedback prose>" }   Authorization: Bearer <EXTRACT_TOKEN>
// GET  /health
//
// A daily token budget keeps usage inside the free Workers AI allocation (10,000 Neurons/day; clairic-flash
// is 9,091 Neurons per million input tokens, so ~1.1M tokens). Clairic reads the whole state once per pass
// (one pass per text field plus one for the rest), so each request reserves a worst-case estimate BEFORE the
// model runs. KV is eventually consistent, so concurrent requests can undercount; the budget (DAILY_TOKENS,
// default 400k = ~3,600 Neurons) is set to about a third of the allocation so even a large undercount stays
// free. Over budget it answers 429 and the client falls back to no extraction.

const MAX_TEXT = 2000;
// Measured live on 2026-12-01: a 24-token feedback cost 4,722-4,910 input tokens (schema ~4,050-4,214) over
// 10-20 passes, i.e. 28-30 tokens per state token beyond the schema. Reserve 40 per state token to stay above
// that; settleTokens() charges the reported usage if a call still used more.
const SCHEMA_TOKENS = 5000;
const STATE_MULTIPLIER = 40;

const FIELDS = {
  command: {
    type: 'text',
    instructions: 'The exact shell command or tool call the person objected to, copied as written. Null if the feedback quotes no command.',
  },
  mistake: {
    type: 'text',
    instructions: 'What the agent did wrong, in the person\'s words.',
  },
  paths: {
    type: 'list',
    items: 'text',
    instructions: 'File or directory paths the feedback names.',
  },
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Worst-case input tokens for one request: every pass re-reads the state and the schema. */
function estimateTokens(text) {
  return SCHEMA_TOKENS + STATE_MULTIPLIER * Math.ceil(text.length / 3);
}

async function reserveTokens(env, tokens) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `tokens:${day}`;
  const used = Number(await env.QUOTA.get(key)) || 0;
  const cap = Number(env.DAILY_TOKENS) || 400000;
  if (used + tokens > cap) return { ok: false, used, cap };
  await env.QUOTA.put(key, String(used + tokens), { expirationTtl: 3 * 86400 });
  return { ok: true, used: used + tokens, cap, key };
}

/** Replace the reservation with what the model reported (refund the unused part, or charge the overrun). */
async function settleTokens(env, quota, reserved, actual) {
  // No or zero reported usage keeps the full reservation (never refund on missing data).
  if (!Number.isFinite(actual) || actual <= 0 || actual === reserved) return quota.used;
  const used = Math.max(0, (Number(await env.QUOTA.get(quota.key)) || 0) + (actual - reserved));
  await env.QUOTA.put(quota.key, String(used), { expirationTtl: 3 * 86400 });
  return used;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return json({ ok: true, model: env.MODEL });
    if (url.pathname !== '/extract' || request.method !== 'POST') return json({ error: 'not found' }, 404);

    const auth = request.headers.get('authorization') || '';
    if (!env.EXTRACT_TOKEN || !sameToken(auth.replace(/^Bearer\s+/i, ''), env.EXTRACT_TOKEN)) {
      return json({ error: 'unauthorized' }, 401);
    }

    let body;
    try { body = await request.json(); } catch { return json({ error: 'body must be JSON' }, 400); }
    const text = body && typeof body.text === 'string' ? body.text.trim().slice(0, MAX_TEXT) : '';
    if (!text) return json({ error: 'text is required' }, 400);

    const reserved = estimateTokens(text);
    const quota = await reserveTokens(env, reserved);
    if (!quota.ok) return json({ error: 'daily free-tier cap reached', cap: quota.cap }, 429);

    try {
      const result = await env.AI.run(env.MODEL, {
        model: env.MODEL.replace('@cf/cloudflare/', ''),
        state: text,
        fields: FIELDS,
      });
      const used = await settleTokens(env, quota, reserved, Number(result.usage && result.usage.input_tokens));
      return json({ model: env.MODEL, answers: result.answers, usage: result.usage, quota: { usedTokens: used, capTokens: quota.cap } });
    } catch (err) {
      // The error text stays in the Worker log; callers get no internal detail.
      console.error('clairic extraction failed:', String(err && err.message || err).slice(0, 300));
      return json({ error: 'extraction failed' }, 502);
    }
  },
};

export { FIELDS, estimateTokens };
