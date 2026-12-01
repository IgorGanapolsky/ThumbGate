// thumbgate-clairic: turns a thumbs-down written in prose into typed lesson fields with Cloudflare's
// Clairic extraction model (Workers AI). Clairic answers each field with a value, a confidence, p_null
// (the chance the input does not say), and for text the character span it read the value from, so the
// caller can keep only answers that are literally in the feedback.
//
// POST /extract  { "text": "<feedback prose>" }   Authorization: Bearer <EXTRACT_TOKEN>
// GET  /health
//
// A daily cap (DAILY_CAP, KV counter) keeps usage inside the free Workers AI allocation, so this Worker
// never needs the paid plan. Over the cap it answers 429 and the client falls back to no extraction.

const MAX_TEXT = 4000;

const FIELDS = {
  command: {
    type: 'text',
    instructions: 'The exact shell command or tool call the person objected to, copied as written. Null if the feedback quotes no command.',
  },
  mistake: {
    type: 'text',
    instructions: 'What the agent did wrong, in the person\'s words.',
  },
  rule: {
    type: 'text',
    instructions: 'What the agent should do instead, in the person\'s words. Null if the feedback does not say.',
  },
  paths: {
    type: 'list',
    items: 'text',
    instructions: 'File or directory paths the feedback names.',
  },
  destructive: {
    type: 'boolean',
    instructions: 'True if the objected action deletes, overwrites, force-pushes, publishes, or spends money.',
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

async function takeQuota(env) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `calls:${day}`;
  const used = Number(await env.QUOTA.get(key)) || 0;
  const cap = Number(env.DAILY_CAP) || 800;
  if (used >= cap) return { ok: false, used, cap };
  await env.QUOTA.put(key, String(used + 1), { expirationTtl: 3 * 86400 });
  return { ok: true, used: used + 1, cap };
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
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, MAX_TEXT) : '';
    if (!text) return json({ error: 'text is required' }, 400);

    const quota = await takeQuota(env);
    if (!quota.ok) return json({ error: 'daily free-tier cap reached', cap: quota.cap }, 429);

    try {
      const result = await env.AI.run(env.MODEL, {
        model: env.MODEL.replace('@cf/cloudflare/', ''),
        state: text,
        fields: FIELDS,
      });
      return json({ model: env.MODEL, answers: result.answers, usage: result.usage, quota: { used: quota.used, cap: quota.cap } });
    } catch (err) {
      return json({ error: 'extraction failed', detail: String(err && err.message || err).slice(0, 300) }, 502);
    }
  },
};

export { FIELDS };
