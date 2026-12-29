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
// Recall on the hosted connector is read-only on the caller's own lessons: 3 a day.
// See docs/designs/2026-12-24-free-connector-recall.md.
const FREE_DAILY_RECALLS = 3;
const FREE_ACCOUNT_TOOLS = new Set(['add_thumbs_down_note', 'capture_feedback', 'feedback_stats', 'feedback_summary', 'recall']);
// Counted tools: the usage-entry field that holds the count, and the daily limit.
const COUNTED_TOOLS = {
  capture_feedback: { field: 'captures', limit: FREE_DAILY_CAPTURES, label: 'thumbs' },
  // Same daily allowance as capture_feedback: a note is a thumb.
  add_thumbs_down_note: { field: 'captures', limit: FREE_DAILY_CAPTURES, label: 'thumbs' },
  recall: { field: 'recalls', limit: FREE_DAILY_RECALLS, label: 'recalls' },
};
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
    limits: { capturesPerDay: FREE_DAILY_CAPTURES, recallsPerDay: FREE_DAILY_RECALLS, tools: [...FREE_ACCOUNT_TOOLS] },
  };
}

function usagePath(feedbackDir) {
  return path.join(feedbackDir, 'free-account-usage.json');
}

// No file yet is an empty ledger. Any other failure (unreadable, corrupt) returns null: the callers
// refuse the call, because treating it as empty would reset every account's allowance and the next write
// would replace the whole file.
function readUsage(feedbackDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(usagePath(feedbackDir), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch (err) {
    return err && err.code === 'ENOENT' ? {} : null;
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
 * May this free account run this tool now? Counts a call only when asked to (count: true), so a
 * refused or failed call never spends the day's allowance. Call after the key has been validated.
 * Returns { allowed: true, day } for a counted tool (day is the UTC date used for the count),
 * { allowed: true } for the uncounted read-only tools, or { allowed: false, message } (no links).
 */
function checkFreeAllowance({ key, toolName, feedbackDir, count = false, now = new Date() }) {
  if (!FREE_ACCOUNT_TOOLS.has(toolName)) {
    return { allowed: false, message: `${toolName} is not on your plan.` };
  }
  const counted = COUNTED_TOOLS[toolName];
  if (!counted) return { allowed: true };
  const day = now.toISOString().slice(0, 10);
  const usage = readUsage(feedbackDir);
  if (!usage) return { allowed: false, message: 'Could not read today\'s usage, try again shortly.' };
  const digest = freeUsageDigest(key);
  const entry = usage[digest] && usage[digest].day === day ? usage[digest] : { day, captures: 0, recalls: 0 };
  if ((entry[counted.field] || 0) >= counted.limit) {
    return { allowed: false, message: `Free plan: ${counted.limit} ${counted.label} a day, used up for today. It resets at midnight UTC.${counted.field === 'captures' ? ` ${NOT_SAVED_NOTICE}` : ''}` };
  }
  if (count) {
    entry[counted.field] = (entry[counted.field] || 0) + 1;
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
  return { allowed: true, day };
}

/** Give back one reserved call of a tool (default capture_feedback) on the day it was reserved. */
function releaseFreeCapture({ key, feedbackDir, tool = 'capture_feedback', day = new Date().toISOString().slice(0, 10) }) {
  const counted = COUNTED_TOOLS[tool];
  if (!counted) return;
  const usage = readUsage(feedbackDir);
  if (!usage) return;
  const digest = freeUsageDigest(key);
  const entry = usage[digest];
  if (!entry || entry.day !== day || (entry[counted.field] || 0) < 1) return;
  entry[counted.field] -= 1;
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
  log(`Free plan: ${FREE_DAILY_CAPTURES} thumbs and ${FREE_DAILY_RECALLS} recalls a day. ${UPGRADE_NOTE}`);
  return 0;
}

module.exports = {
  connectCommand,
  FREE_PLAN, FREE_DAILY_CAPTURES, FREE_DAILY_RECALLS, FREE_ACCOUNT_TOOLS,
  freeCustomerId, isFreePlan, isConnectorOnlyKey, issueFreeKey, releaseFreeCapture, checkFreeAllowance,
};
