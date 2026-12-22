'use strict';
// Client side of the signed Pro token flow: fetch a 7-day token for a marker key and keep it fresh.
// Design: docs/designs/2026-12-22-signed-pro-keys-phase1.md.
const path = require('path');
const {
  isMarkerKey,
  findCountedToken,
  verifyCountedToken,
  getEffectiveKey,
} = require('./license');
const { tokenForKey, writeLicenseFile } = require('./license-file');

const REFRESH_HOST = 'https://thumbgate.ai';
const REFRESH_TIMEOUT_MS = 5000;

/**
 * POST the marker key to the refresh route and store the token once it verifies locally.
 * Returns { outcome, status, message }. `host` is a function argument for tests only; no
 * environment variable can redirect the bearer key.
 */
async function refreshLicense({
  env = process.env,
  homeDir,
  host = REFRESH_HOST,
  fetchImpl = globalThis.fetch,
  now = Math.floor(Date.now() / 1000),
  timeoutMs = REFRESH_TIMEOUT_MS,
  trustedKeys, // tests inject a throwaway public keyset; production uses the shipped one
} = {}) {
  const { key } = getEffectiveKey({ env, homeDir });
  if (!isMarkerKey(key)) return { outcome: 'not_applicable', message: 'This key does not need a signed token.' };
  if (typeof fetchImpl !== 'function') return { outcome: 'error', message: 'No network client available.' };

  let res;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      res = await fetchImpl(`${host}/v1/license/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Cache-Control': 'no-store' },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { outcome: 'error', message: 'Could not reach thumbgate.ai; the license renews at your next session start.' };
  }

  if (res.status === 200) {
    let body = null;
    try { body = await res.json(); } catch { /* handled below */ }
    const verified = body && verifyCountedToken(key, body.token, { now, trustedKeys });
    if (!verified) {
      return {
        outcome: 'error',
        status: 200,
        message: 'Received a token that did not verify: your system clock looks wrong, or this ThumbGate is too old (run npm update).',
      };
    }
    writeLicenseFile({
      token: body.token,
      tokenExp: verified.exp,
      tokenFor: tokenForKey(key),
      lastOutcome: 'ok',
    }, { homeDir });
    return { outcome: 'ok', status: 200, exp: verified.exp, tier: verified.tier, message: 'Pro license renewed.' };
  }
  if (res.status === 401) {
    // The subscription ended. A marker key is never Pro by shape, so dropping the token is safe.
    writeLicenseFile({ token: null, tokenExp: null, tokenFor: null, lastOutcome: 'inactive' }, { homeDir });
    return { outcome: 'inactive', status: 401, message: 'Subscription inactive: local Pro has ended.' };
  }
  if (res.status === 409) {
    writeLicenseFile({ lastOutcome: 'rotated' }, { homeDir });
    return { outcome: 'rotated', status: 409, message: 'This key was replaced: activate your new key (thumbgate pro --activate <key>).' };
  }
  return { outcome: 'error', status: res.status, message: `License service answered ${res.status}; nothing changed.` };
}

module.exports = {
  REFRESH_HOST,
  refreshLicense,
};
