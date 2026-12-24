'use strict';
// Free-plan hosted key. `thumbgate connect` asks the hosted server for one key per install; that
// key signs in to the Claude connector (/mcp) with a small allowance, and upgrades in place when
// the account turns Pro. The key store and its validation stay in scripts/billing.js: this file
// only decides who may mint a free key and what a free key may do. See docs/designs/2026-12-22-free-hosted-key.md.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { NOT_SAVED_NOTICE } = require('./rate-limiter');

const FREE_PLAN = 'free';
// Same numbers as the local free tier (scripts/rate-limiter.js): 2 thumbs a day, read-only stats.
const FREE_DAILY_CAPTURES = 2;
const FREE_ACCOUNT_TOOLS = new Set(['capture_feedback', 'feedback_stats', 'feedback_summary']);
const INSTALL_ID_RE = /^[A-Za-z0-9-]{16,64}$/;
const ISSUE_WINDOW_MS = 60 * 60 * 1000;
const ISSUE_MAX_PER_WINDOW = 5;
const issueAttempts = new Map();

function freeCustomerId(installId) {
  return `free-${crypto.createHash('sha256').update(String(installId)).digest('hex').slice(0, 24)}`;
}

function isFreePlan(meta) {
  return Boolean(meta) && String(meta.plan || '').trim().toLowerCase() === FREE_PLAN;
}

/** A key minted by `thumbgate connect` (not a signup or checkout key): it works on the hosted /mcp connector only. */
function isConnectorOnlyKey(meta) {
  return isFreePlan(meta) && String(meta.source || '') === 'free_install';
}

function underIssueLimit(clientId, now = Date.now()) {
  const recent = (issueAttempts.get(clientId) || []).filter((t) => now - t < ISSUE_WINDOW_MS);
  if (recent.length >= ISSUE_MAX_PER_WINDOW) {
    issueAttempts.set(clientId, recent);
    return false;
  }
  recent.push(now);
  issueAttempts.set(clientId, recent);
  if (issueAttempts.size > 5000) issueAttempts.delete(issueAttempts.keys().next().value);
  return true;
}

/** Mint (or return) the one free key for an install. Same install, same key. */
function issueFreeKey({ installId, clientId = 'unknown', billing, now = Date.now() }) {
  const id = String(installId || '').trim();
  if (!INSTALL_ID_RE.test(id)) return { ok: false, status: 400, error: 'installId must be 16-64 letters, digits or dashes' };
  if (!underIssueLimit(clientId, now)) return { ok: false, status: 429, error: 'too many key requests from this network, try again later' };
  const issued = billing.provisionApiKey(freeCustomerId(id), { installId: id, plan: FREE_PLAN, tier: 'Free', source: 'free_install' });
  if (!issued || !issued.key) return { ok: false, status: 403, error: 'a free key is not available for this install' };
  // The install id is an analytics identifier, not a secret: never hand an issued key out a second time.
  if (issued.reused) {
    return { ok: false, status: 409, error: 'a free key was already issued for this install; use the copy saved in ~/.thumbgate/hosted-key' };
  }
  return {
    ok: true,
    key: issued.key,
    plan: FREE_PLAN,
    reused: Boolean(issued.reused),
    limits: { capturesPerDay: FREE_DAILY_CAPTURES, tools: [...FREE_ACCOUNT_TOOLS] },
  };
}

function usagePath(feedbackDir) {
  return path.join(feedbackDir, 'free-account-usage.json');
}

function readUsage(feedbackDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(usagePath(feedbackDir), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

const UPGRADE_NOTE = 'Pro lifts this: https://thumbgate.ai/pricing';
const FREE_USAGE_SALT = 'thumbgate-free-account-usage-v1';
const FREE_USAGE_DIGEST_CACHE_LIMIT = 2048;
const freeUsageDigestCache = new Map();

/**
 * Deterministic 32-hex daily usage key for free-tier accounts. Uses memory-hard scrypt
 * (matching src/api/server.js hashDataIdentity) so OAuth/API credentials are never hashed
 * with a fast digest, with bounded memoization so repeated checks stay O(1).
 */
function freeUsageDigest(key) {
  const normalized = String(key);
  const cached = freeUsageDigestCache.get(normalized);
  if (cached) return cached;
  const derived = crypto.scryptSync(
    normalized,
    FREE_USAGE_SALT,
    16,
    { N: 16384, r: 8, p: 1 },
  ).toString('hex');
  if (freeUsageDigestCache.size >= FREE_USAGE_DIGEST_CACHE_LIMIT) freeUsageDigestCache.clear();
  freeUsageDigestCache.set(normalized, derived);
  return derived;
}

/**
 * May this free account run this tool now? Counts a capture only when asked to (count: true), so a
 * refused or failed call never spends the day's allowance. Call after the key has been validated.
 */
function checkFreeAllowance({ key, toolName, feedbackDir, count = false, now = new Date() }) {
  if (!FREE_ACCOUNT_TOOLS.has(toolName)) {
    return { allowed: false, message: `${toolName} needs Pro on a free account. ${UPGRADE_NOTE}` };
  }
  if (toolName !== 'capture_feedback') return { allowed: true };
  const day = now.toISOString().slice(0, 10);
  const usage = readUsage(feedbackDir);
  const digest = freeUsageDigest(key);
  const entry = usage[digest] && usage[digest].day === day ? usage[digest] : { day, captures: 0 };
  if (entry.captures >= FREE_DAILY_CAPTURES) {
    return { allowed: false, message: `Free plan: ${FREE_DAILY_CAPTURES} thumbs a day, used up for today. ${NOT_SAVED_NOTICE} ${UPGRADE_NOTE}` };
  }
  if (count) {
    entry.captures += 1;
    usage[digest] = entry;
    for (const [k, v] of Object.entries(usage)) if (v.day !== day) delete usage[k];
    try {
      fs.mkdirSync(feedbackDir, { recursive: true });
      const tmp = `${usagePath(feedbackDir)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(usage), { mode: 0o600 });
      fs.renameSync(tmp, usagePath(feedbackDir));
    } catch {
      return { allowed: false, message: 'Could not record today\'s usage, try again shortly.' };
    }
  }
  return { allowed: true };
}

/** Give back one reserved thumb when the capture was refused or failed. */
function releaseFreeCapture({ key, feedbackDir, now = new Date() }) {
  const day = now.toISOString().slice(0, 10);
  const usage = readUsage(feedbackDir);
  const digest = freeUsageDigest(key);
  const entry = usage[digest];
  if (!entry || entry.day !== day || entry.captures < 1) return;
  entry.captures -= 1;
  try {
    const tmp = `${usagePath(feedbackDir)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(usage), { mode: 0o600 });
    fs.renameSync(tmp, usagePath(feedbackDir));
  } catch { /* the allowance stays spent; the user can retry tomorrow */ }
}

/** `thumbgate connect`: get this install's free hosted key and keep a copy (owner-only file) for the Claude sign-in. */
async function connectCommand({ baseUrl, installId, home, fetchImpl = fetch, log = console.log }) {
  const savedFile = path.join(home, '.thumbgate', 'hosted-key');
  let saved = '';
  try { saved = fs.readFileSync(savedFile, 'utf8').trim(); } catch { /* none yet */ }
  if (saved) {
    log('Your free ThumbGate key for the Claude connector:');
    log(`  ${saved}`);
    log(`In Claude, add the connector ${baseUrl}/mcp and paste this key when it asks you to sign in.`);
    return 0;
  }
  const res = await fetchImpl(`${baseUrl}/v1/keys/free`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ installId }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.key) {
    log(`Could not get a free key (${res.status}): ${body.error || 'try again later'}`);
    return 1;
  }
  const file = path.join(home, '.thumbgate', 'hosted-key');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${body.key}\n`, { mode: 0o600 });
  log('Your free ThumbGate key for the Claude connector:');
  log(`  ${body.key}`);
  log(`Saved to ${file}. In Claude, add the connector ${baseUrl}/mcp and paste this key when it asks you to sign in.`);
  log(`Free plan: ${FREE_DAILY_CAPTURES} thumbs a day. ${UPGRADE_NOTE}`);
  return 0;
}

module.exports = {
  connectCommand,
  FREE_PLAN, FREE_DAILY_CAPTURES, FREE_ACCOUNT_TOOLS,
  freeCustomerId, isFreePlan, isConnectorOnlyKey, issueFreeKey, releaseFreeCapture, checkFreeAllowance,
};
