'use strict';
// Directory reviewer key: a time-limited, connector-only key whose tenant holds invented sample lessons, so a
// connector-directory reviewer can exercise the 7 account tools without touching real data.
// Design: docs/designs/2026-12-24-directory-reviewer-key.md. The key store entry lives in scripts/billing.js
// (issueDirectoryReviewKey, validateApiKey, keyStatus); this file owns seeding, the sweep and the daily counters.
// Server code is never imported here: the server passes callTool, withDataScope and hashDataIdentity in.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDirectoryReviewKey, isKeyLive } = require('./billing');

const MARKER_FILE = '.directory-review';
const MARKER_GRACE_MS = 15 * 60 * 1000;
const PARTITION_RE = /^tenant_[0-9a-f]{24}$/;
const CUSTOMER_ID_RE = /^dirrev-[0-9a-f]{32}$/;
const SEED_PATH = path.join(__dirname, '..', 'fixtures', 'directory-review-sample', 'seed.json');
const USAGE_FILE = 'directory-review-usage.json';
const DAILY_CALL_LIMIT = 500;
const DAILY_CAPTURE_LIMIT = 50;
const USAGE_KEEP_DAYS = 2;
const LIMIT_MESSAGE = 'Daily limit for this review key reached; it resets at 00:00 UTC.';

// Partitions being minted right now (between creating the directory and inserting the key). The sweep never touches them.
const minting = new Set();

function defaultLog(line) { console.warn(line); }

/** True when the entry is a review key whose stored partition is the one its own customerId hashes to (an edited partition fails). */
function isReviewPartition(entry, hashDataIdentity, cache) {
  if (!isDirectoryReviewKey(entry)) return false;
  if (cache && cache.has(entry)) return cache.get(entry);
  const partition = entry.partition;
  const ok = typeof entry.customerId === 'string' && CUSTOMER_ID_RE.test(entry.customerId)
    && typeof partition === 'string' && PARTITION_RE.test(partition)
    && hashDataIdentity('tenant', entry.customerId) === partition;
  if (cache) cache.set(entry, ok);
  return ok;
}

/** Strict child of FEEDBACK_DIR/tenants, never a symlink; null when the name does not qualify. */
function resolveTenantDir(feedbackDir, partition) {
  if (typeof partition !== 'string' || !PARTITION_RE.test(partition)) return null;
  const root = path.resolve(feedbackDir, 'tenants');
  const dir = path.resolve(root, partition);
  if (path.dirname(dir) !== root) return null;
  return dir;
}

function removeTenantDir(feedbackDir, partition) {
  const dir = resolveTenantDir(feedbackDir, partition);
  if (!dir) return false;
  let stat;
  try { stat = fs.lstatSync(dir); } catch { return false; }
  if (stat.isSymbolicLink()) { fs.unlinkSync(dir); return true; }
  if (!stat.isDirectory()) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

function writeFileAtomic(target, content) {
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function loadSeedRecords(seedPath = SEED_PATH) {
  const parsed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  const records = Array.isArray(parsed) ? parsed : parsed && parsed.records;
  if (!Array.isArray(records) || records.length === 0) throw new Error('directory review seed has no records');
  return records;
}

function seedArguments(record) {
  const signal = record.feedback === 'up' ? 'up' : record.feedback === 'down' ? 'down' : null;
  if (!signal) throw new Error(`seed record has an invalid feedback value: ${String(record.feedback)}`);
  return {
    signal,
    context: record.context,
    ...(record.whatWentWrong ? { whatWentWrong: record.whatWentWrong } : {}),
    ...(record.whatToChange ? { whatToChange: record.whatToChange } : {}),
    ...(record.whatWorked ? { whatWorked: record.whatWorked } : {}),
    tags: Array.isArray(record.tags) ? record.tags : [],
  };
}

/**
 * Create the tenant directory with its marker, then capture every seed record into it through callTool (never the HTTP
 * handler, so free caps, recordUsage, funnel events and ACCOUNT_MCP_BLOCKED_ARGS are not involved). All or nothing:
 * a rejected record throws and the caller removes the directory. Runs outside withKeyStoreLock.
 */
async function seedDirectoryReviewTenant({ feedbackDir, partitionDir, tenantId, principalId, callTool, withDataScope, seedPath, now = Date.now() }) {
  if (typeof callTool !== 'function' || typeof withDataScope !== 'function') throw new Error('callTool and withDataScope are required');
  const tenantsRoot = path.resolve(feedbackDir, 'tenants');
  const dir = path.resolve(partitionDir);
  if (path.dirname(dir) !== tenantsRoot || !PARTITION_RE.test(path.basename(dir))) {
    throw new Error('partitionDir must be a tenant directory directly under FEEDBACK_DIR/tenants');
  }
  const records = loadSeedRecords(seedPath);
  fs.mkdirSync(dir, { recursive: true });
  // The marker goes first: a crash after this leaves a directory the sweep removes after 15 minutes.
  writeFileAtomic(path.join(dir, MARKER_FILE), JSON.stringify({ mintedAt: new Date(now).toISOString() }));
  const scope = {
    kind: 'tenant',
    feedbackDir: dir,
    tenantId,
    ...(principalId ? { principalId } : {}),
    authContext: { tier: 'pro', tenantId },
  };
  for (const [index, record] of records.entries()) {
    const result = await withDataScope(scope, () => callTool('capture_feedback', seedArguments(record), {
      serverName: 'mcp-http',
      agentId: 'directory-review-seed',
      seeding: true,
    }));
    if (!result || result.isError || result.structuredContent?.accepted === false) {
      throw new Error(`seed record ${index + 1} was not accepted: ${result?.structuredContent?.reason || 'rejected'}`);
    }
  }
  return { seeded: records.length };
}

/**
 * Delete directory review tenants that must no longer exist. See the design's lifecycle step 5.
 * (a) the partition of every review entry that is expired or inactive (identity-checked first);
 * (b) any directory holding the marker whose entry is gone or not live, minted over 15 minutes ago and not minting now.
 */
function sweepDirectoryReviewTenants({ feedbackDir, store, healthy = true, minting: mintingSet = minting, hashDataIdentity, nowMs = Date.now(), log = defaultLog }) {
  const result = { removed: [], skipped: [], markerRuleSkipped: false };
  const entries = Object.values((store && store.keys) || {}).filter(isDirectoryReviewKey);
  const cache = new Map();
  const wanted = new Set();
  const liveKeyIds = new Set();
  const liveByPartition = new Set();
  for (const entry of entries) {
    if (isKeyLive(entry, nowMs)) {
      liveKeyIds.add(entry.keyId);
      if (typeof entry.partition === 'string') liveByPartition.add(entry.partition);
      continue;
    }
    if (!isReviewPartition(entry, hashDataIdentity, cache)) {
      result.skipped.push(entry.keyId || 'unknown');
      log(`[directory-review] sweep skipped an entry whose partition failed the identity check (keyId=${String(entry.keyId || 'unknown').slice(0, 12)})`);
      continue;
    }
    if (mintingSet.has(entry.partition)) continue;
    wanted.add(entry.partition);
  }
  for (const partition of wanted) {
    if (removeTenantDir(feedbackDir, partition)) result.removed.push(partition);
  }

  const root = path.resolve(feedbackDir, 'tenants');
  let names = [];
  try { names = fs.readdirSync(root); } catch { /* no tenants yet */ }
  const markered = [];
  for (const name of names) {
    if (!PARTITION_RE.test(name)) continue;
    const dir = path.join(root, name);
    let stat;
    try { stat = fs.lstatSync(dir); } catch { continue; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    let marker;
    try { marker = fs.lstatSync(path.join(dir, MARKER_FILE)); } catch { continue; }
    if (marker.isFile()) markered.push({ name, dir, markerPath: path.join(dir, MARKER_FILE), markerMtimeMs: marker.mtimeMs });
  }
  const storeEmpty = Object.keys((store && store.keys) || {}).length === 0;
  if (!healthy || (storeEmpty && markered.length > 0)) {
    // A corrupt or empty key store read must not delete live reviewers' data.
    result.markerRuleSkipped = true;
    if (markered.length > 0) log(`[directory-review] sweep skipped the orphan rule: key store ${healthy ? 'is empty' : 'did not parse'} while ${markered.length} marker director${markered.length === 1 ? 'y exists' : 'ies exist'}`);
  } else {
    for (const { name, markerPath, markerMtimeMs } of markered) {
      if (mintingSet.has(name) || liveByPartition.has(name)) continue;
      let mintedMs = NaN;
      try { mintedMs = Date.parse(JSON.parse(fs.readFileSync(markerPath, 'utf8')).mintedAt); } catch { /* unreadable marker: fall back to its file time */ }
      if (!Number.isFinite(mintedMs)) mintedMs = markerMtimeMs;
      if (nowMs - mintedMs < MARKER_GRACE_MS) continue;
      if (removeTenantDir(feedbackDir, name) && !result.removed.includes(name)) result.removed.push(name);
    }
  }
  if (healthy) {
    try { pruneUsage(liveKeyIds, { feedbackDir, now: nowMs }); } catch { /* counters are best-effort */ }
  }
  return result;
}

// ---- Daily counters (directory-review-usage.json, one server instance) ----

function usageFile(feedbackDir) { return path.join(feedbackDir, USAGE_FILE); }

function readUsageFile(feedbackDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(usageFile(feedbackDir), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

function writeUsageFile(feedbackDir, usage) {
  fs.mkdirSync(feedbackDir, { recursive: true });
  writeFileAtomic(usageFile(feedbackDir), JSON.stringify(usage));
}

function nowMsOf(now) { return now instanceof Date ? now.getTime() : Number.isFinite(now) ? now : Date.now(); }
function dayOf(ms) { return new Date(ms).toISOString().slice(0, 10); }
function minuteOf(ms) { return new Date(Math.floor(ms / 60000) * 60000).toISOString(); }

function pruneDays(row, ms) {
  const cutoff = ms - (USAGE_KEEP_DAYS - 1) * 24 * 60 * 60 * 1000;
  const oldestKept = dayOf(cutoff);
  for (const day of Object.keys(row.days || {})) if (day < oldestKept) delete row.days[day];
}

/** Reserve one unit now (synchronously, so overlapping calls cannot all pass). kind: 'call' or 'capture'. */
function reserve(keyId, kind, { feedbackDir, now } = {}) {
  const limit = kind === 'call' ? DAILY_CALL_LIMIT : kind === 'capture' ? DAILY_CAPTURE_LIMIT : 0;
  if (!limit || !keyId || !feedbackDir) return { allowed: false, limit, used: 0, message: LIMIT_MESSAGE };
  const ms = nowMsOf(now);
  const usage = readUsageFile(feedbackDir);
  const row = usage[keyId] && typeof usage[keyId] === 'object' ? usage[keyId] : { days: {} };
  row.days = row.days && typeof row.days === 'object' ? row.days : {};
  const day = dayOf(ms);
  const today = row.days[day] || { calls: 0, captures: 0 };
  const field = kind === 'call' ? 'calls' : 'captures';
  if ((Number(today[field]) || 0) >= limit) return { allowed: false, limit, used: Number(today[field]) || 0, message: LIMIT_MESSAGE };
  today[field] = (Number(today[field]) || 0) + 1;
  row.days[day] = today;
  if (kind === 'call') row.lastUsedAt = minuteOf(ms);
  pruneDays(row, ms);
  usage[keyId] = row;
  try { writeUsageFile(feedbackDir, usage); } catch {
    return { allowed: false, limit, used: today[field] - 1, message: 'Review key usage could not be recorded, try again shortly.' };
  }
  return { allowed: true, limit, used: today[field] };
}

/** Give back one reserved unit (a failed capture gives back its capture reservation only). */
function release(keyId, kind, { feedbackDir, now } = {}) {
  if (!keyId || !feedbackDir || !['call', 'capture'].includes(kind)) return;
  const ms = nowMsOf(now);
  const usage = readUsageFile(feedbackDir);
  const today = usage[keyId]?.days?.[dayOf(ms)];
  const field = kind === 'call' ? 'calls' : 'captures';
  if (!today || !(today[field] > 0)) return;
  today[field] -= 1;
  try { writeUsageFile(feedbackDir, usage); } catch { /* the unit stays spent until tomorrow */ }
}

/**
 * Reserve what one tools/call needs: one call, and for capture_feedback one capture. A refused call does not count,
 * so the call unit is given back when the capture cap is the one that refused.
 */
function reserveToolCall(keyId, toolName, options = {}) {
  const call = reserve(keyId, 'call', options);
  if (!call.allowed) return { allowed: false, message: call.message, captureReserved: false };
  if (toolName !== 'capture_feedback') return { allowed: true, captureReserved: false };
  const capture = reserve(keyId, 'capture', options);
  if (!capture.allowed) {
    release(keyId, 'call', options);
    return { allowed: false, message: capture.message, captureReserved: false };
  }
  return { allowed: true, captureReserved: true };
}

function readUsage(keyId, { feedbackDir, now } = {}) {
  const row = feedbackDir ? readUsageFile(feedbackDir)[keyId] : null;
  const today = row?.days?.[dayOf(nowMsOf(now))] || {};
  return { callsToday: Number(today.calls) || 0, capturesToday: Number(today.captures) || 0, lastUsedAt: row?.lastUsedAt || null };
}

/** Drop counter rows of keyIds that are unknown or no longer live. */
function pruneUsage(liveKeyIds, { feedbackDir, now } = {}) {
  const usage = readUsageFile(feedbackDir);
  const ms = nowMsOf(now);
  let changed = false;
  for (const keyId of Object.keys(usage)) {
    if (!liveKeyIds.has(keyId)) { delete usage[keyId]; changed = true; continue; }
    const before = JSON.stringify(usage[keyId]);
    pruneDays(usage[keyId], ms);
    if (JSON.stringify(usage[keyId]) !== before) changed = true;
  }
  if (changed) writeUsageFile(feedbackDir, usage);
}

module.exports = {
  MARKER_FILE, MARKER_GRACE_MS, PARTITION_RE, CUSTOMER_ID_RE, SEED_PATH, USAGE_FILE,
  DAILY_CALL_LIMIT, DAILY_CAPTURE_LIMIT, LIMIT_MESSAGE,
  minting, isDirectoryReviewKey, isReviewPartition, removeTenantDir, loadSeedRecords,
  seedDirectoryReviewTenant, sweepDirectoryReviewTenants,
  reserve, release, reserveToolCall, readUsage, pruneUsage,
};
