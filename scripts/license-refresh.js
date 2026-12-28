'use strict';
// Client side of the signed Pro token flow: fetch a 7-day token for a marker key and keep it fresh.
// Design: docs/designs/2026-12-22-signed-pro-keys-phase1.md.
const path = require('path');
const { spawn } = require('child_process');
const {
  isMarkerKey,
  findCountedToken,
  verifyCountedToken,
  getEffectiveKey,
} = require('./license');
const { claimAttempt, isLegacyTokenForTag, readLicenseData, tokenForKey, writeLicenseFile } = require('./license-file');

const REFRESH_HOST = 'https://thumbgate.ai';
const REFRESH_TIMEOUT_MS = 5000;
const RENEWAL_WINDOW_SECONDS = 345600; // 4 days
const ATTEMPT_GAP_SECONDS = 21600; // 6 hours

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

  // A slow response must not touch state saved for a different key meanwhile (e.g. `pro --activate`).
  const sameKey = () => getEffectiveKey({ env, homeDir }).key === key;
  let res;
  let body = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      res = await fetchImpl(`${host}/v1/license/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Cache-Control': 'no-store' },
        signal: controller.signal,
      });
      // the timer stays armed until the body is read, so a stalled body cannot hang the caller
      if (res.status === 200) {
        try { body = await res.json(); } catch (err) { if (controller.signal.aborted) throw err; }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { outcome: 'error', message: 'Could not reach thumbgate.ai; the license renews at your next session start.' };
  }

  if (res.status === 200) {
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
    }, { homeDir, when: sameKey });
    return { outcome: 'ok', status: 200, exp: verified.exp, tier: verified.tier, message: 'Pro license renewed.' };
  }
  if (res.status === 401) {
    // The subscription ended. A marker key is never Pro by shape, so dropping the token is safe.
    writeLicenseFile({ token: null, tokenExp: null, tokenFor: null, lastOutcome: 'inactive' }, { homeDir, when: sameKey });
    return { outcome: 'inactive', status: 401, message: 'Subscription inactive: local Pro has ended.' };
  }
  if (res.status === 409) {
    writeLicenseFile({ lastOutcome: 'rotated' }, { homeDir, when: sameKey });
    return { outcome: 'rotated', status: 409, message: 'This key was replaced: activate your new key (thumbgate pro --activate <key>).' };
  }
  return { outcome: 'error', status: res.status, message: `License service answered ${res.status}; nothing changed.` };
}

/** Pure decision used by maybeSpawnLicenseRefresh: does this install need a refresh attempt now? */
function needsRefresh({ env = process.env, homeDir, now = Math.floor(Date.now() / 1000) } = {}) {
  const { key } = getEffectiveKey({ env, homeDir });
  if (!isMarkerKey(key)) return false;
  const counted = findCountedToken(key, { env, homeDir, now });
  if (!counted) return true;
  return counted.exp - now < RENEWAL_WINDOW_SECONDS;
}

/**
 * One-line notice for `thumbgate pro`: a marker key close to expiry or without a token, or an
 * early warning for a shape-only legacy key while enforcement is off. null when nothing applies.
 */
function renewalNotice({ env = process.env, homeDir, now = Math.floor(Date.now() / 1000) } = {}) {
  const { key } = getEffectiveKey({ env, homeDir });
  if (!key) return null;
  if (isMarkerKey(key)) {
    const counted = findCountedToken(key, { env, homeDir, now });
    if (!counted) return 'Pro license is not active on this machine: run `thumbgate pro --refresh` (needs an active subscription).';
    if (counted.exp - now < 172800) {
      const day = new Date(counted.exp * 1000).toISOString().slice(0, 10);
      return `Pro license renews by ${day}, run \`thumbgate pro --refresh\` if offline.`;
    }
    return null;
  }
  const { isEnforced } = require('./entitlement');
  if (!isEnforced(env) && require('./license').isValidKey(key, { env })) {
    return 'This key is accepted by shape and will stop counting as Pro when enforcement is enabled.';
  }
  return null;
}

/**
 * Called at session start and MCP startup. Spawns a detached `pro --refresh --quiet` when the
 * effective key is a marker key, CI is unset, a token is missing or inside the renewal window, and
 * the six-hour attempt gap allows it. Never throws and never blocks.
 */
function maybeSpawnLicenseRefresh({
  env = process.env,
  homeDir,
  now = Math.floor(Date.now() / 1000),
  spawnImpl = spawn,
  cliPath = path.join(__dirname, '..', 'bin', 'cli.js'),
} = {}) {
  try {
    if (env.CI) return false;
    if (!needsRefresh({ env, homeDir, now })) return false;
    const existing = readLicenseData(homeDir);
    const gapSeconds = (!existing.key && existing.token && isLegacyTokenForTag(existing.tokenFor))
      ? 60
      : ATTEMPT_GAP_SECONDS;
    if (!claimAttempt({ homeDir, gapSeconds, nowSeconds: now })) return false;
    const child = spawnImpl(process.execPath, [cliPath, 'pro', '--refresh', '--quiet'], {
      detached: true,
      stdio: 'ignore',
      env,
    });
    if (child && typeof child.on === 'function') child.on('error', () => { /* a failed spawn is harmless */ });
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  REFRESH_HOST,
  RENEWAL_WINDOW_SECONDS,
  ATTEMPT_GAP_SECONDS,
  refreshLicense,
  needsRefresh,
  renewalNotice,
  maybeSpawnLicenseRefresh,
};
