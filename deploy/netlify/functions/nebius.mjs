// OpenAI-compatible, spend-guarded front door to Nebius Token Factory, for agents that need an inference fallback
// (Hermes on Railway sets it as a custom provider). POST /hooks/nebius/v1/chat/completions with
// Authorization: Bearer NEBIUS_RELAY_TOKEN (or NEMOTRON_RELAY_TOKEN). GET /hooks/nebius/status shows the ledger. Caps: see lib/nebius.mjs.
import { safeEqual } from './lib/wa.mjs';
import { chat, status, toSse } from './lib/nebius.mjs';
import { logAttempt, makeLimiter } from './lib/nemotron.mjs';

const allow = makeLimiter(30, 60_000);
const json = (obj, code = 200) => new Response(JSON.stringify(obj), { status: code, headers: { 'content-type': 'application/json' } });

export default async (req) => {
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  // NEBIUS_RELAY_TOKEN when set, else the existing NEMOTRON_RELAY_TOKEN, so agents that already hold it need nothing new.
  const token = process.env.NEBIUS_RELAY_TOKEN || process.env.NEMOTRON_RELAY_TOKEN;
  if (!bearer || !token || !safeEqual(bearer, token)) {
    logAttempt('nebius', 'denied');
    return new Response('unauthorized', { status: 401 });
  }
  const { pathname } = new URL(req.url);
  if (req.method === 'GET' && pathname.endsWith('/status')) return json(await status());
  if (req.method !== 'POST' || !pathname.endsWith('/chat/completions')) return json({ error: 'POST /hooks/nebius/v1/chat/completions' }, 404);
  if (!allow()) {
    logAttempt('nebius', 'rate_limited');
    return json({ error: 'rate limited' }, 429);
  }
  let payload;
  try {
    payload = await req.json();
  } catch {
    return json({ error: 'bad json' }, 400);
  }
  const out = await chat(payload, { key: process.env.NEBIUS_API_KEY });
  logAttempt('nebius', out.ok ? 'ok' : 'failed', { status: out.status, total_usd: out.ledger && +out.ledger.total.toFixed(4) });
  if (out.ok && payload && payload.stream === true) return new Response(toSse(out.data), { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
  return out.ok ? json(out.data) : json({ error: { message: out.error, type: 'spend_guard' } }, out.status);
};

export const config = { path: ['/hooks/nebius/v1/chat/completions', '/hooks/nebius/status'] };
