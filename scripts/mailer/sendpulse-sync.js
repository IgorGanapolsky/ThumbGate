'use strict';

// Adds new ThumbGate signups to a SendPulse mailing list so a SendPulse
// Automation 360 flow ("contact added to list") can run the onboarding and
// upgrade sequence. Off unless all three env vars are set:
//   SENDPULSE_API_USER_ID, SENDPULSE_API_SECRET, SENDPULSE_ADDRESS_BOOK_ID
// Never throws: always resolves to { synced, reason }.

const TOKEN_URL = 'https://api.sendpulse.com/oauth/access_token';
const API_BASE = 'https://api.sendpulse.com';
const TOKEN_SAFETY_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;
const VALID_EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@.]{2,63}$/;

let cachedToken = null; // { value, expiresAt }

function getConfig(env = process.env) {
  const clientId = String(env.SENDPULSE_API_USER_ID || '').trim();
  const clientSecret = String(env.SENDPULSE_API_SECRET || '').trim();
  const addressBookId = String(env.SENDPULSE_ADDRESS_BOOK_ID || '').trim();
  if (!clientId || !clientSecret || !/^\d+$/.test(addressBookId)) return null;
  return { clientId, clientSecret, addressBookId };
}

function isConfigured(env = process.env) {
  return getConfig(env) !== null;
}

function resetTokenCache() {
  cachedToken = null;
}

async function fetchWithTimeout(fetchImpl, url, init) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
  try {
    return await fetchImpl(url, controller ? { ...init, signal: controller.signal } : init);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getAccessToken(config, fetchImpl, now = Date.now()) {
  if (cachedToken && cachedToken.expiresAt > now) return cachedToken.value;
  const res = await fetchWithTimeout(fetchImpl, TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }),
  });
  if (!res.ok) throw new Error(`token_http_${res.status}`);
  const body = await res.json();
  if (!body || typeof body.access_token !== 'string') throw new Error('token_missing');
  const ttlMs = Math.max(0, Number(body.expires_in || 3600) * 1000 - TOKEN_SAFETY_MS);
  cachedToken = { value: body.access_token, expiresAt: now + ttlMs };
  return cachedToken.value;
}

function cleanVariables(variables) {
  const out = {};
  for (const [key, value] of Object.entries(variables || {})) {
    if (value === null || value === undefined || value === '') continue;
    out[key] = String(value).slice(0, 200);
  }
  return out;
}

/**
 * Add one email to the configured SendPulse list.
 * @param {object} opts
 * @param {string} opts.email
 * @param {string} [opts.source]  where the signup came from (newsletter, sso_github, npm_postinstall...)
 * @param {object} [opts.variables] extra contact fields
 * @param {Function} [opts.fetchImpl]
 * @param {Function} [opts.isBlocked] returns true for test/internal addresses to skip
 * @param {object} [opts.env]
 */
async function syncSignupToSendPulse({ email, source, variables, fetchImpl, isBlocked, env } = {}) {
  const config = getConfig(env);
  if (!config) return { synced: false, reason: 'not_configured' };
  const normalized = String(email || '').trim().toLowerCase();
  if (!VALID_EMAIL_RE.test(normalized)) return { synced: false, reason: 'invalid_email' };
  if (typeof isBlocked === 'function' && isBlocked(normalized)) {
    return { synced: false, reason: 'blocked_recipient' };
  }
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return { synced: false, reason: 'no_fetch' };
  try {
    const token = await getAccessToken(config, doFetch);
    const res = await fetchWithTimeout(doFetch, `${API_BASE}/addressbooks/${config.addressBookId}/emails`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        emails: [{
          email: normalized,
          variables: cleanVariables({ source: source || 'unknown', ...variables }),
        }],
      }),
    });
    if (res.status === 401) resetTokenCache();
    if (!res.ok) return { synced: false, reason: `http_${res.status}` };
    return { synced: true, reason: null };
  } catch (err) {
    return { synced: false, reason: `error:${(err && err.message) || 'unknown'}` };
  }
}

module.exports = {
  syncSignupToSendPulse,
  isConfigured,
  resetTokenCache,
  _getConfig: getConfig,
};
