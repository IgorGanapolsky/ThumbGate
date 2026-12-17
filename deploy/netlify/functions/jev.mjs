// Spend-guarded, LTSafe-pinned front door to TypeSafe AI Jev 1.16.0 (`POST /v1/systemone`).
// POST /hooks/jev/v1/systemone with Authorization: Bearer JEV_RELAY_TOKEN (or NEMOTRON_RELAY_TOKEN).
// GET /hooks/jev/status returns active LTSafe model, regional endpoint, key presence (bool only), and spend ledger.
import { safeEqual } from './lib/wa.mjs';
import { systemOne, status } from './lib/jev.mjs';
import { logAttempt, makeLimiter } from './lib/nemotron.mjs';

const allow = makeLimiter(30, 60_000);
const json = (obj, code = 200) =>
  new Response(JSON.stringify(obj), { status: code, headers: { 'content-type': 'application/json' } });

export default async (req) => {
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const token = process.env.JEV_RELAY_TOKEN || process.env.NEMOTRON_RELAY_TOKEN;
  if (!bearer || !token || !safeEqual(bearer, token)) {
    logAttempt('jev', 'denied');
    return new Response('unauthorized', { status: 401 });
  }
  const { pathname } = new URL(req.url);
  if (req.method === 'GET' && pathname.endsWith('/status')) return json(await status());
  if (req.method !== 'POST' || !pathname.endsWith('/v1/systemone')) {
    return json({ error: 'POST /hooks/jev/v1/systemone or GET /hooks/jev/status' }, 404);
  }
  if (!allow()) {
    logAttempt('jev', 'rate_limited');
    return json({ error: 'rate limited' }, 429);
  }
  let payload;
  try {
    payload = await req.json();
  } catch {
    return json({ error: 'bad json' }, 400);
  }
  const out = await systemOne(payload, { key: process.env.TYPESAFE_API_KEY });
  logAttempt('jev', out.ok ? 'ok' : 'failed', {
    status: out.status,
    total_usd: out.ledger && +out.ledger.total.toFixed(6),
  });
  return out.ok
    ? json(out.data)
    : json({ error: { message: out.error, type: 'jev_guard' } }, out.status);
};

export const config = { path: ['/hooks/jev/v1/systemone', '/hooks/jev/status'] };
