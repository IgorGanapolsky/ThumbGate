#!/usr/bin/env node
'use strict';

/**
 * hosted-feedback-sync.js
 *
 * Pulls thumbs-up / thumbs-down feedback that was recorded on the hosted
 * ThumbGate server (https://thumbgate.ai/mcp, the remote MCP connector used
 * from claude.ai chats, Claude Desktop, Claude projects and cloud Claude Code
 * sessions) into the LOCAL ThumbGate store, through the normal captureFeedback
 * pipeline. That way feedback given anywhere becomes the same local lessons,
 * prevention rules and PreToolUse gates as feedback typed in a local session.
 *
 * Flow:
 *   1. Resolve an operator/admin key (same order as sync-telemetry-from-prod.js:
 *      env THUMBGATE_OPERATOR_KEY > ~/.config/thumbgate/operator.json > env
 *      THUMBGATE_API_KEY). The key is never printed.
 *   2. POST <base>/v1/lessons/export (inline bundle).
 *   3. Keep only hosted feedback events (ids starting with "fb_"; the export
 *      also lists the derived memory rows, which captureFeedback re-derives).
 *   4. Skip ids already recorded in <feedbackDir>/hosted-feedback-sync-state.json
 *      and anything that this machine itself pushed (tag "local-origin").
 *   5. captureFeedback() each new one with tags hosted-connector + origin tags.
 *
 * Usage:
 *   node scripts/hosted-feedback-sync.js [--dry-run] [--json] [--base-url URL]
 *   npx thumbgate sync-hosted
 *
 * The other direction (this machine -> the signed-in hosted dashboard) lives in the
 * "Push" half of this file and is opt-in per account:
 *   npx thumbgate sync login     link this machine: approve the code in the signed-in browser
 *   npx thumbgate sync push      send feedback, lessons, blocks and warnings (first run is the backfill)
 *   npx thumbgate sync status    what is linked and what is still pending
 *   npx thumbgate sync logout    forget the link on this machine
 * After login the session-start and prompt hooks run `sync auto` detached, throttled to one run per 10 minutes.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { captureFeedback, buildFeedbackSourceIdentity } = require('./feedback-loop');
const { normalizeFeedbackStrength } = require('./feedback-schema');
const { resolveFeedbackDir } = require('./feedback-paths');
const { resolveOperatorConfig } = require('./sync-telemetry-from-prod');
const { resolveLocalProject } = require('./project-identity');

const EXPORT_PATH = '/v1/lessons/export';
const STATE_FILE = 'hosted-feedback-sync-state.json';
const DEFAULT_HOSTED_BASE_URL = 'https://thumbgate.ai';
const DEFAULT_TIMEOUT_MS = 8000;

function getStatePath(options = {}) {
  const feedbackDir = options.feedbackDir || resolveFeedbackDir({});
  return path.join(feedbackDir, STATE_FILE);
}

function readState(statePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      processedIds: Array.isArray(raw.processedIds) ? raw.processedIds : [],
      lastSyncAt: raw.lastSyncAt || null,
    };
  } catch {
    return { processedIds: [], lastSyncAt: null };
  }
}

function writeState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  // Every id is kept: dropping old ids would re-import them on the next run.
  const tmp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, statePath);
}

function normalizeSignal(signal) {
  const s = String(signal || '').toLowerCase();
  if (['down', 'negative', 'thumbs_down', 'thumbsdown'].includes(s)) return 'down';
  if (['up', 'positive', 'thumbs_up', 'thumbsup'].includes(s)) return 'up';
  return null;
}

/**
 * A hosted lesson belongs here when it has no project (claude.ai chats, Desktop)
 * or its project is the one this checkout resolves to. Lessons from other
 * projects stay on the server so they never gate the wrong repository.
 */
function belongsToProject(lesson, projectKey) {
  const key = lesson && lesson.projectKey;
  return !key || key === 'unassigned' || key === projectKey;
}

/** Hosted feedback events that should become local lessons, oldest first. */
function selectHostedFeedback(bundle, processed = new Set()) {
  const lessons = bundle && Array.isArray(bundle.lessons) ? bundle.lessons : [];
  return lessons
    .filter((l) => l && typeof l.id === 'string' && l.id.startsWith('fb_'))
    .filter((l) => normalizeSignal(l.signal))
    .filter((l) => !processed.has(l.id))
    .filter((l) => !(Array.isArray(l.tags) && l.tags.includes('local-origin')))
    .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || ''), 'en'));
}

async function fetchHostedLessons({ baseUrl, apiKey, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}${EXPORT_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ inline: true }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = new Error(`hosted export failed: HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const body = await res.json();
    return body.bundle || { lessons: [] };
  } finally {
    clearTimeout(timer);
  }
}

async function syncHostedFeedback(options = {}) {
  const config = resolveOperatorConfig({ baseUrl: options.baseUrl, configPath: options.configPath });
  const apiKey = options.apiKey || config.apiKey;
  const baseUrl = options.baseUrl
    || process.env.THUMBGATE_HOSTED_BASE_URL
    || (config.baseUrl && !config.baseUrl.includes('railway.app') ? config.baseUrl : DEFAULT_HOSTED_BASE_URL);
  if (!apiKey) {
    return { ok: false, skipped: true, reason: 'no_operator_key', imported: 0 };
  }
  const statePath = getStatePath(options);
  const state = readState(statePath);
  const processed = new Set(state.processedIds);

  const bundle = await fetchHostedLessons({
    baseUrl,
    apiKey,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
  const cwd = options.cwd || process.cwd();
  const local = options.localProject || resolveLocalProject(cwd);
  const candidates = selectHostedFeedback(bundle, processed);
  const fresh = candidates.filter((l) => belongsToProject(l, local.projectKey));
  const skippedOtherProject = candidates.length - fresh.length;
  const capture = options.captureImpl || captureFeedback;
  const imported = [];
  const failed = [];
  const rejected = [];
  for (const lesson of fresh) {
    const signal = normalizeSignal(lesson.signal);
    if (!options.dryRun) {
      const tags = [...new Set([...(Array.isArray(lesson.tags) ? lesson.tags : []), 'hosted-connector', 'hosted-sync'])];
      const actor = String(lesson.actor || '').trim().toLowerCase();
      let reviewOrigin;
      if (actor === 'agent') {
        reviewOrigin = 'automated';
      } else if (actor === 'relayed') {
        reviewOrigin = 'agent_relayed';
      } else if (typeof lesson.reviewOrigin === 'string' && lesson.reviewOrigin.trim()) {
        reviewOrigin = lesson.reviewOrigin.trim();
      } else {
        reviewOrigin = 'human';
      }
      let result;
      try {
        result = capture({
          signal,
          strength: normalizeFeedbackStrength(lesson.strength),
          context: lesson.context || lesson.title || '',
          whatWentWrong: lesson.whatWentWrong || undefined,
          whatToChange: lesson.whatToChange || undefined,
          whatWorked: lesson.whatWorked || undefined,
          tags,
          skill: lesson.skill || undefined,
          reviewOrigin,
          ...(actor ? { actor } : {}),
          sourceEvent: buildFeedbackSourceIdentity({
            signal,
            promptText: lesson.context || lesson.title || lesson.id,
            promptId: lesson.id,
            timestamp: Date.parse(lesson.timestamp || '') || Date.now(),
            source: 'hosted-connector',
          }),
          cwd,
        }, options.feedbackDir ? { feedbackDir: options.feedbackDir, cwd } : { cwd });
      } catch (err) {
        // Left out of processedIds so the next run retries it.
        failed.push({ id: lesson.id, error: err.message });
        continue;
      }
      if (result && result.accepted === false) {
        // A capture still in progress elsewhere may yet fail: retry next run.
        if (result.pending) { failed.push({ id: lesson.id, error: result.reason || 'capture_in_progress' }); continue; }
        // A permanent rejection (invalid payload, already captured) is not retried.
        processed.add(lesson.id);
        rejected.push({ id: lesson.id, reason: result.reason || result.status || 'rejected' });
        continue;
      }
      processed.add(lesson.id);
    }
    imported.push({ id: lesson.id, signal, timestamp: lesson.timestamp || null });
  }
  if (!options.dryRun) {
    writeState(statePath, { processedIds: [...processed], lastSyncAt: new Date().toISOString(), baseUrl });
  }
  return {
    ok: true,
    baseUrl,
    keySource: options.apiKey ? 'option' : config.keySource,
    hostedFeedback: (bundle.lessons || []).filter((l) => String(l.id || '').startsWith('fb_')).length,
    projectKey: local.projectKey,
    imported: imported.length,
    skippedOtherProject,
    failed,
    rejected,
    importedIds: imported,
    dryRun: Boolean(options.dryRun),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Push: this machine -> the signed-in hosted account (opt-in; see the header).
// The server half (device codes, tokens, ingest) is in the same file so the npm bundle does not grow.
// ---------------------------------------------------------------------------------------------------------------

const LINK_FILE = 'hosted-sync.json';
const PUSH_STATE_FILE = 'hosted-sync-push-state.json';
const DEVICE_STORE_FILE = 'sync-devices.json';
const SYNC_KINDS = { feedback: 'feedback-log.jsonl', lesson: 'memory-log.jsonl', gate: 'audit-trail.jsonl' };
const PUSH_BATCH_ROWS = 150;
const PUSH_MIN_INTERVAL_MS = 10 * 60 * 1000;
const DEVICE_CODE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_DEVICE_CODES = 200;
const MAX_INGEST_ROWS = 500;
const GATE_DECISIONS_SYNCED = new Set(['deny', 'block', 'warn', 'approve', 'override', 'log']);
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function redactForSync(text) {
  try {
    return require('./secret-scanner').redactText(text);
  } catch {
    return String(text).replace(/[A-Za-z0-9_+/=-]{32,}/g, '[masked]');
  }
}

function clip(value, max) {
  if (typeof value !== 'string' || !value) return undefined;
  const text = redactForSync(value).replace(/\u0000/g, '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function clipTags(tags, extra = []) {
  const list = Array.isArray(tags) ? tags.filter((t) => typeof t === 'string').map((t) => t.slice(0, 40)) : [];
  return [...new Set([...list.slice(0, 12), ...extra])];
}

function isIsoTime(value) {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

function strip(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

/**
 * The only fields that ever leave the machine. Tool inputs, commands, conversation windows and file paths stay
 * local; free text is cut and passed through the secret redactor. The server runs the same function on arrival.
 */
function sanitizeSyncRow(kind, row) {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id || row.id.length > 120) return null;
  const timestamp = isIsoTime(row.timestamp) ? row.timestamp : null;
  if (!timestamp) return null;
  const project = {
    projectKey: typeof row.projectKey === 'string' ? row.projectKey.slice(0, 120) : undefined,
    projectName: clip(row.projectName, 80),
  };
  if (kind === 'feedback') {
    const signal = normalizeSignal(row.signal);
    if (!signal) return null;
    // The device already ran the one counter (statusline-human-counts) over its own rows, including the rules that need
    // fields that never leave the machine (scope.sessionId, sourceEvent, the not-counted ledger). Its verdict travels
    // with the row, so the account counts the same thumbs the status line does (Igor, 7 Dec 2026: 34/28 vs 45/73).
    const stamped = typeof row.humanCounted === 'boolean' ? row.humanCounted : undefined;
    let origin = ['human', 'automated', 'unverified'].includes(row.reviewOrigin) ? row.reviewOrigin : 'unverified';
    if (stamped === true) origin = 'human';
    else if (stamped === false && origin === 'human') origin = 'unverified';
    return strip({
      id: row.id,
      timestamp,
      humanCounted: stamped,
      signal: signal === 'up' ? 'positive' : 'negative',
      strength: normalizeFeedbackStrength(row.strength),
      context: clip(row.context, 500),
      whatWentWrong: clip(row.whatWentWrong, 400),
      whatToChange: clip(row.whatToChange, 400),
      whatWorked: clip(row.whatWorked, 400),
      reasoning: clip(row.reasoning, 300),
      tags: clipTags(row.tags, ['local-origin', 'device-sync']),
      skill: clip(row.skill, 80),
      reviewOrigin: origin,
      actionType: clip(row.actionType, 40),
      failureType: clip(row.failureType, 60),
      tool: clip(row.lastAction && row.lastAction.tool, 60),
      ...project,
    });
  }
  if (kind === 'lesson') {
    if (row.pruned) return null;
    return strip({
      id: row.id,
      timestamp,
      title: clip(row.title, 200),
      content: clip(row.content, 800),
      category: clip(row.category, 40),
      importance: typeof row.importance === 'string' ? row.importance.slice(0, 20) : undefined,
      strength: normalizeFeedbackStrength(row.strength),
      tags: clipTags(row.tags, ['local-origin', 'device-sync']),
      sourceFeedbackId: typeof row.sourceFeedbackId === 'string' ? row.sourceFeedbackId.slice(0, 120) : undefined,
      reviewOrigin: ['human', 'automated', 'unverified'].includes(row.reviewOrigin) ? row.reviewOrigin : 'unverified',
      occurrences: Number.isFinite(row.occurrences) ? row.occurrences : undefined,
      whatWentWrong: clip(row.whatWentWrong, 400),
      whatToChange: clip(row.whatToChange, 400),
      whatWorked: clip(row.whatWorked, 400),
      ...project,
    });
  }
  if (kind === 'gate') {
    if (!GATE_DECISIONS_SYNCED.has(String(row.decision))) return null;
    return strip({
      id: row.id,
      timestamp,
      toolName: clip(row.toolName, 80),
      decision: row.decision,
      gateId: clip(row.gateId, 80),
      message: clip(row.message, 300),
      severity: clip(row.severity, 20),
      source: clip(row.source, 40),
      host: clip(row.host, 40),
      agentId: clip(row.agentId, 80),
      ...project,
    });
  }
  return null;
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

// ---- Server half: device codes, tokens, ingest ----------------------------------------------------------------

function readDeviceStore(dir) {
  const raw = readJsonFile(path.join(dir, DEVICE_STORE_FILE), {});
  return { codes: raw.codes || {}, devices: raw.devices || {} };
}

function writeDeviceStore(dir, store) {
  writeJsonFile(path.join(dir, DEVICE_STORE_FILE), store);
}

function newUserCode() {
  const pick = () => USER_CODE_ALPHABET[crypto.randomInt(USER_CODE_ALPHABET.length)];
  return `${Array.from({ length: 4 }, pick).join('')}-${Array.from({ length: 4 }, pick).join('')}`;
}

/** Start a link: the CLI keeps deviceCode secret and shows userCode to the person. */
function createDeviceCode(dir, options = {}) {
  const now = options.now ?? Date.now();
  const store = readDeviceStore(dir);
  for (const [hash, entry] of Object.entries(store.codes)) if (entry.expiresAt <= now) delete store.codes[hash];
  if (Object.keys(store.codes).length >= MAX_PENDING_DEVICE_CODES) return { ok: false, error: 'too_many_pending' };
  const deviceCode = crypto.randomBytes(24).toString('hex');
  const userCode = newUserCode();
  store.codes[sha256(deviceCode)] = {
    userCode,
    label: clip(options.label, 80) || 'ThumbGate CLI',
    scope: options.scope === 'team' ? 'team' : 'dashboard',
    createdAt: now,
    expiresAt: now + DEVICE_CODE_TTL_MS,
    status: 'pending',
  };
  writeDeviceStore(dir, store);
  return { ok: true, deviceCode, userCode, expiresIn: Math.round(DEVICE_CODE_TTL_MS / 1000), interval: 3 };
}

/** A signed-in person approves the code; identity says whose data the token may write. */
function approveDeviceCode(dir, userCode, identity, options = {}) {
  const now = options.now ?? Date.now();
  const wanted = String(userCode || '').trim().toUpperCase();
  const store = readDeviceStore(dir);
  const hash = Object.keys(store.codes).find((h) => store.codes[h].userCode === wanted && store.codes[h].expiresAt > now);
  if (!hash) return { ok: false, error: 'unknown_or_expired_code' };
  if (!identity || !identity.subjectType) return { ok: false, error: 'not_signed_in' };
  if (identity.subjectType === 'sso_free' && store.codes[hash].scope !== 'team') return { ok: false, error: 'free_account_can_only_link_a_team' };
  // A code started with scope "team" only ever yields a team token, whoever approves it.
  const scoped = store.codes[hash].scope === 'team' ? { ...identity, scope: 'team' } : identity;
  store.codes[hash] = { ...store.codes[hash], status: 'approved', identity: scoped, approvedAt: now };
  writeDeviceStore(dir, store);
  return { ok: true, label: store.codes[hash].label };
}

/** The CLI polls with its secret deviceCode; the token is handed out exactly once. */
function exchangeDeviceCode(dir, deviceCode, options = {}) {
  const now = options.now ?? Date.now();
  const store = readDeviceStore(dir);
  const hash = sha256(deviceCode);
  const entry = store.codes[hash];
  if (!entry || entry.expiresAt <= now) return { status: 'expired' };
  if (entry.status !== 'approved') return { status: 'pending' };
  const token = `tgsync_${crypto.randomBytes(32).toString('hex')}`;
  store.devices[sha256(token)] = { identity: entry.identity, label: entry.label, createdAt: now, lastSeenAt: now };
  delete store.codes[hash];
  writeDeviceStore(dir, store);
  return { status: 'approved', token, identity: { subjectType: entry.identity.subjectType, email: entry.identity.email || null } };
}

function resolveDeviceToken(dir, token, options = {}) {
  if (typeof token !== 'string' || !token.startsWith('tgsync_')) return null;
  const store = readDeviceStore(dir);
  const hash = sha256(token);
  const device = store.devices[hash];
  if (!device) return null;
  const now = options.now ?? Date.now();
  if (now - (device.lastSeenAt || 0) > 60 * 1000) {
    store.devices[hash] = { ...device, lastSeenAt: now };
    writeDeviceStore(dir, store);
  }
  return device;
}

function revokeDeviceToken(dir, token) {
  const store = readDeviceStore(dir);
  const hash = sha256(token);
  if (!store.devices[hash]) return false;
  delete store.devices[hash];
  writeDeviceStore(dir, store);
  return true;
}

const ingestedIdCache = new Map();

function loadIngestedIds(file) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return new Set(); }
  const cached = ingestedIdCache.get(file);
  if (cached && cached.size === size) return cached.ids;
  const ids = new Set();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /"id":"([^"\\]{1,120})"/.exec(line);
    if (m) ids.add(m[1]);
  }
  ingestedIdCache.set(file, { size, ids });
  return ids;
}

/** Append new rows (deduped by id) to the account's store. Returns counts; never trusts the sender's fields. */
function ingestRows(dir, kind, rows, options = {}) {
  const filename = SYNC_KINDS[kind];
  if (!filename) return { ok: false, error: 'unknown_kind' };
  if (!Array.isArray(rows)) return { ok: false, error: 'rows_must_be_an_array' };
  if (rows.length > MAX_INGEST_ROWS) return { ok: false, error: 'too_many_rows', max: MAX_INGEST_ROWS };
  const file = path.join(dir, filename);
  const ids = loadIngestedIds(file);
  const syncedAt = new Date(options.now || Date.now()).toISOString();
  const lines = [];
  let duplicates = 0;
  let rejected = 0;
  for (const raw of rows) {
    const clean = sanitizeSyncRow(kind, raw);
    if (!clean) { rejected += 1; continue; }
    if (ids.has(clean.id)) { duplicates += 1; continue; }
    ids.add(clean.id);
    lines.push(JSON.stringify({ ...clean, syncOrigin: 'device', syncedAt }));
  }
  if (lines.length) {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    ingestedIdCache.delete(file);
  }
  return { ok: true, accepted: lines.length, duplicates, rejected };
}

function countIngested(dir) {
  const out = {};
  for (const [kind, filename] of Object.entries(SYNC_KINDS)) {
    const file = path.join(dir, filename);
    let n = 0;
    try { for (const line of fs.readFileSync(file, 'utf8').split('\n')) if (line.includes('"syncOrigin":"device"')) n += 1; } catch { /* none yet */ }
    out[kind] = n;
  }
  return out;
}

/**
 * Remove every row a device pushed (syncOrigin "device") from the hosted store, keeping everything else. This is the
 * undo for a sync that took in rows it should not have; the machine's own local logs are never touched.
 */
function purgeIngested(dir) {
  const out = {};
  for (const [kind, filename] of Object.entries(SYNC_KINDS)) {
    const file = path.join(dir, filename);
    let removed = 0;
    try {
      const keep = [];
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        if (line.includes('"syncOrigin":"device"')) {
          let origin = null;
          try { origin = JSON.parse(line).syncOrigin; } catch { /* keep a torn line */ }
          if (origin === 'device') { removed += 1; continue; }
        }
        keep.push(line);
      }
      if (removed) {
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, keep.length ? `${keep.join('\n')}\n` : '', { mode: 0o600 });
        fs.renameSync(tmp, file);
        ingestedIdCache.delete(file);
      }
    } catch { /* no file yet */ }
    out[kind] = removed;
  }
  return out;
}

// ---- Client half: link, collect, push -------------------------------------------------------------------------

function resolveSyncDir(options = {}) {
  return options.syncDir || process.env.THUMBGATE_SYNC_DIR || path.join(os.homedir(), '.thumbgate');
}

function readLink(options = {}) {
  const link = readJsonFile(path.join(resolveSyncDir(options), LINK_FILE), null);
  return link && typeof link.token === 'string' && link.token ? link : null;
}

function readPushState(options = {}) {
  const raw = readJsonFile(path.join(resolveSyncDir(options), PUSH_STATE_FILE), {});
  return { ids: raw.ids || {}, lastAttemptAt: raw.lastAttemptAt || 0, lastPushAt: raw.lastPushAt || null, lastResult: raw.lastResult || null };
}

function writePushState(state, options = {}) {
  writeJsonFile(path.join(resolveSyncDir(options), PUSH_STATE_FILE), state);
}

/**
 * Store directories that belong to this account: the root, root/projects/*, and the nested root/.thumbgate that a
 * hook run from the home folder writes to. Folders on the excluded-stores list (employer work) are never read.
 */
function localStoreDirs(root, options = {}) {
  const dirs = [root, path.join(root, '.thumbgate')];
  // The store the current project's hooks write to (<project>/.thumbgate), only for a push the owner ran by hand.
  // A detached hook run (`sync auto`) can start inside any repo, including employer work, so it never reads it.
  if (options.includeCwd) try { dirs.push(require('./feedback-paths').resolveFeedbackDir({ cwd: options.cwd || process.cwd() })); } catch { /* no project store */ }
  const projects = path.join(root, 'projects');
  try {
    for (const item of fs.readdirSync(projects, { withFileTypes: true })) if (item.isDirectory()) dirs.push(path.join(projects, item.name));
  } catch { /* no projects folder */ }
  let excluded = () => false;
  try { excluded = require('./feedback-store-registry').isExcludedStore; } catch { /* registry optional */ }
  return [...new Set(dirs.map((d) => path.resolve(d)))].filter((dir) => {
    try {
      const st = fs.lstatSync(dir);
      return st.isDirectory() && !st.isSymbolicLink() && !excluded(dir);
    } catch { return false; }
  });
}

function* jsonlRows(file) {
  let text;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 256 * 1024 * 1024) return;
    text = fs.readFileSync(file, 'utf8');
  } catch { return; }
  for (const line of text.split('\n')) {
    if (!line || line.length > 4 * 1024 * 1024) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && !Array.isArray(row)) yield row;
    } catch { /* skip a torn line */ }
  }
}

/** Sanitized rows of one kind across the account's stores, oldest first, deduped by id. */
function collectLocalRows(root, kind, options = {}) {
  const seen = new Map();
  let skipKey = () => false;
  try { skipKey = require('./feedback-store-registry').projectKeyFilter(); } catch { /* registry optional */ }
  const dirs = localStoreDirs(root, options);
  // Which feedback rows the status line counts as a person's thumb: the same function, over the same stores.
  let counted = null;
  if (kind === 'feedback') {
    try {
      const { collectAllProjectsThumbs } = require('./statusline-human-counts');
      counted = new Set(collectAllProjectsThumbs({ onlyDirs: dirs, env: options.env }).thumbs.map((t) => t.row.id).filter(Boolean));
    } catch { counted = null; /* unstamped rows fall back to the account's own rule */ }
  }
  for (const dir of dirs) {
    for (const row of jsonlRows(path.join(dir, SYNC_KINDS[kind]))) {
      // Rows a shared store keeps for an excluded (employer) project never leave the machine.
      if (row.projectKey && skipKey(row.projectKey)) continue;
      const clean = sanitizeSyncRow(kind, counted ? { ...row, humanCounted: counted.has(row.id) } : row);
      if (clean && !seen.has(clean.id)) seen.set(clean.id, clean);
    }
  }
  return [...seen.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp, 'en'));
}

function openInBrowser(url) {
  try {
    // Only an http(s) address is ever handed to the OS, and never through a shell (no `cmd /c start`), so a crafted
    // value cannot add a command (CodeQL js/command-line-injection).
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const { spawn } = require('node:child_process');
    const [cmd, args] = process.platform === 'darwin' ? ['open', [parsed.href]]
      : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', parsed.href]]
        : ['xdg-open', [parsed.href]];
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch { return false; }
}

async function postJson(url, body, { token, fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, ok: res.ok, body: json || {} };
}

function resolveSyncBaseUrl(options = {}) {
  return String(options.baseUrl || process.env.THUMBGATE_HOSTED_BASE_URL || DEFAULT_HOSTED_BASE_URL).replace(/\/+$/, '');
}

/** Link this machine to the signed-in account: print a code, wait for approval in the browser, keep the token. */
async function loginDevice(options = {}) {
  const log = options.log || ((line) => process.stdout.write(`${line}\n`));
  const baseUrl = resolveSyncBaseUrl(options);
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const started = await postJson(`${baseUrl}/v1/sync/device/code`, { label: options.label || os.hostname(), ...(options.scope === 'team' ? { scope: 'team' } : {}) }, options);
  if (!started.ok || !started.body.deviceCode) return { ok: false, error: started.body.error || `HTTP ${started.status}` };
  const { deviceCode, userCode, expiresIn, interval } = started.body;
  const url = `${baseUrl}/sync/link?code=${encodeURIComponent(userCode)}${options.scope === 'team' ? '&scope=team' : ''}`;
  log(`Link this machine to your ThumbGate account.\n  1. Open ${url}\n  2. Sign in if asked, check the code is ${userCode}, and press Approve.`);
  if (options.open !== false && (options.openUrl || openInBrowser)(url) !== false) log('  (opened in your browser)');
  const deadline = Date.now() + Math.min(expiresIn || 600, 600) * 1000;
  while (Date.now() < deadline) {
    await sleep((interval || 3) * 1000);
    const polled = await postJson(`${baseUrl}/v1/sync/device/token`, { deviceCode }, options);
    if (polled.body.status === 'approved' && polled.body.token) {
      // A new link is a new destination: its backfill starts from nothing, whatever an earlier account received.
      if (!options.keepPushState) { try { fs.unlinkSync(path.join(resolveSyncDir(options), PUSH_STATE_FILE)); } catch { /* no earlier state */ } }
      writeJsonFile(path.join(resolveSyncDir(options), options.linkFile || LINK_FILE), {
        token: polled.body.token, baseUrl, email: (polled.body.identity && polled.body.identity.email) || null,
        subjectType: polled.body.identity && polled.body.identity.subjectType, linkedAt: new Date().toISOString(),
      });
      return { ok: true, baseUrl, email: (polled.body.identity && polled.body.identity.email) || null };
    }
    if (polled.body.status === 'expired') return { ok: false, error: 'code_expired' };
  }
  return { ok: false, error: 'timed_out_waiting_for_approval' };
}

/** Send every row the account has not received yet. The first run is the backfill; later runs are small. */
async function pushLocalToHosted(options = {}) {
  const link = readLink(options);
  if (!link) return { ok: false, skipped: true, reason: 'not_linked' };
  const root = options.root || resolveSyncDir(options);
  const state = readPushState(options);
  const backfill = Object.keys(state.ids).length === 0;
  const baseUrl = String(link.baseUrl || resolveSyncBaseUrl(options)).replace(/\/+$/, '');
  const perKind = {};
  state.lastAttemptAt = Date.now();
  for (const kind of Object.keys(SYNC_KINDS)) {
    const sent = new Set(state.ids[kind] || []);
    const pending = collectLocalRows(root, kind, { cwd: options.cwd, includeCwd: options.includeCwd }).filter((row) => !sent.has(row.id));
    perKind[kind] = { pending: pending.length, accepted: 0, duplicates: 0, rejected: 0 };
    if (options.dryRun) continue;
    for (let i = 0; i < pending.length; i += PUSH_BATCH_ROWS) {
      const batch = pending.slice(i, i + PUSH_BATCH_ROWS);
      let res;
      try {
        res = await postJson(`${baseUrl}/v1/sync/ingest`, { kind, rows: batch, machine: os.hostname() }, { token: link.token, fetchImpl: options.fetchImpl });
      } catch (err) {
        writePushState({ ...state, lastResult: `network: ${err.message}` }, options);
        return { ok: false, error: 'network', message: err.message, perKind };
      }
      if (res.status === 401) {
        writePushState({ ...state, lastResult: 'token_rejected' }, options);
        return { ok: false, error: 'token_rejected', perKind, hint: 'Run: npx thumbgate sync login' };
      }
      if (!res.ok) {
        writePushState({ ...state, lastResult: `http_${res.status}` }, options);
        return { ok: false, error: `http_${res.status}`, detail: res.body && res.body.error, perKind };
      }
      perKind[kind].accepted += res.body.accepted || 0;
      perKind[kind].duplicates += res.body.duplicates || 0;
      perKind[kind].rejected += res.body.rejected || 0;
      state.ids[kind] = [...new Set([...(state.ids[kind] || []), ...batch.map((r) => r.id)])];
      writePushState(state, options);
    }
  }
  if (!options.dryRun) {
    state.lastPushAt = new Date().toISOString();
    state.lastResult = 'ok';
    writePushState(state, options);
  }
  return { ok: true, backfill, baseUrl, perKind, dryRun: Boolean(options.dryRun) };
}

/** True when `sync auto` should run now: linked, enabled, and not tried in the last 10 minutes. */
function autoPushDue(options = {}) {
  if (process.env.THUMBGATE_HOSTED_SYNC_UP === '0') return false;
  if (!readLink(options)) return false;
  return Date.now() - readPushState(options).lastAttemptAt >= (options.minIntervalMs ?? PUSH_MIN_INTERVAL_MS);
}

async function syncCommand(argv = []) {
  const [sub = 'status', ...rest] = argv;
  const json = rest.includes('--json');
  const baseArg = rest.find((a) => a.startsWith('--base-url='));
  const options = { includeCwd: sub !== 'auto', ...(baseArg ? { baseUrl: baseArg.slice('--base-url='.length) } : {}), open: !rest.includes('--no-open'), dryRun: rest.includes('--dry-run') };
  const say = (text) => process.stdout.write(`${text}\n`);
  if (sub === 'login') {
    const result = await loginDevice(options);
    say(json ? JSON.stringify(result) : result.ok ? `Linked${result.email ? ` as ${result.email}` : ''}. Pushing your history now (backfill)...` : `Link failed: ${result.error}`);
    if (!result.ok) return 1;
    const pushed = await pushLocalToHosted(options);
    say(json ? JSON.stringify(pushed) : formatPush(pushed));
    return pushed.ok ? 0 : 1;
  }
  if (sub === 'push' || sub === 'auto') {
    if (sub === 'auto' && !rest.includes('--force') && !autoPushDue(options)) return 0;
    const result = await pushLocalToHosted(options);
    if (sub === 'auto') return 0; // detached hook run: stay quiet
    say(json ? JSON.stringify(result) : formatPush(result));
    return result.ok || result.skipped ? 0 : 1;
  }
  if (sub === 'purge') {
    const link = readLink(options);
    if (!link) { say('Not linked. Run: npx thumbgate sync login'); return 1; }
    const baseUrl = String(link.baseUrl || resolveSyncBaseUrl(options)).replace(/\/+$/, '');
    let res;
    try { res = await postJson(`${baseUrl}/v1/sync/purge`, { confirm: 'purge-device-rows' }, { token: link.token, fetchImpl: options.fetchImpl }); } catch (err) { res = { ok: false, error: String((err && err.message) || err) }; }
    if (res && res.ok) { try { fs.unlinkSync(path.join(resolveSyncDir(options), PUSH_STATE_FILE)); } catch { /* none */ } }
    say(json ? JSON.stringify(res) : res && res.ok ? `Removed ${res.removed.feedback} feedback, ${res.removed.lesson} lessons, ${res.removed.gate} block/warn events from the hosted account. Your local logs are untouched; run sync push to send a clean copy.` : `Purge failed: ${res && res.error}`);
    return res && res.ok ? 0 : 1;
  }
  if (sub === 'logout') {
    try { fs.unlinkSync(path.join(resolveSyncDir(options), PUSH_STATE_FILE)); } catch { /* none */ }
    try { fs.unlinkSync(path.join(resolveSyncDir(options), LINK_FILE)); say('Unlinked. This machine no longer sends anything to the hosted dashboard.'); } catch { say('Not linked.'); }
    return 0;
  }
  if (sub === 'status') {
    const link = readLink(options);
    const state = readPushState(options);
    const sent = Object.fromEntries(Object.keys(SYNC_KINDS).map((k) => [k, (state.ids[k] || []).length]));
    const result = { linked: Boolean(link), email: link && link.email, baseUrl: link && link.baseUrl, lastPushAt: state.lastPushAt, lastResult: state.lastResult, sent };
    say(json ? JSON.stringify(result) : link ? `Linked${link.email ? ` as ${link.email}` : ''} to ${link.baseUrl}. Last push: ${state.lastPushAt || 'never'} (${state.lastResult || 'n/a'}). Sent: ${sent.feedback} feedback, ${sent.lesson} lessons, ${sent.gate} block/warn events.` : 'Not linked. Run: npx thumbgate sync login');
    return 0;
  }
  say('Usage: thumbgate sync <login|push|status|purge|logout> [--json] [--no-open] [--dry-run]');
  return 1;
}

function formatPush(result) {
  if (result.skipped) return 'Not linked. Run: npx thumbgate sync login';
  if (!result.ok) return `Push failed: ${result.error}${result.hint ? ` (${result.hint})` : ''}`;
  const k = result.perKind;
  return `${result.backfill ? 'Backfill' : 'Push'} to ${result.baseUrl}${result.dryRun ? ' (dry run)' : ''}: ${k.feedback.accepted} feedback, ${k.lesson.accepted} lessons, ${k.gate.accepted} block/warn events accepted (${k.feedback.pending + k.lesson.pending + k.gate.pending} pending before, ${k.feedback.duplicates + k.lesson.duplicates + k.gate.duplicates} already there).`;
}

function parseArgs(argv) {
  const out = { dryRun: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--json') out.json = true;
    else if (a === '--base-url') { out.baseUrl = argv[i + 1]; i += 1; }
    else if (a.startsWith('--base-url=')) out.baseUrl = a.slice('--base-url='.length);
  }
  return out;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  try {
    const result = await syncHostedFeedback(args);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.skipped) {
      process.stdout.write('Hosted sync skipped: no operator key. Set THUMBGATE_OPERATOR_KEY or add operatorKey to ~/.config/thumbgate/operator.json.\n');
    } else {
      process.stdout.write(`Hosted sync from ${result.baseUrl}: ${result.imported} new of ${result.hostedFeedback} hosted feedback events${result.dryRun ? ' (dry run)' : ''}.\n`);
    }
    return (result.ok && !(result.failed || []).length) || result.skipped ? 0 : 1;
  } catch (err) {
    process.stderr.write(`Hosted sync failed: ${err.message}\n`);
    return 1;
  }
}

module.exports = {
  EXPORT_PATH,
  STATE_FILE,
  DEFAULT_HOSTED_BASE_URL,
  normalizeSignal,
  belongsToProject,
  selectHostedFeedback,
  fetchHostedLessons,
  syncHostedFeedback,
  parseArgs,
  main,
  // push half
  SYNC_KINDS,
  sanitizeSyncRow,
  createDeviceCode,
  approveDeviceCode,
  exchangeDeviceCode,
  resolveDeviceToken,
  revokeDeviceToken,
  ingestRows,
  countIngested,
  purgeIngested,
  loginDevice,
  pushLocalToHosted,
  collectLocalRows,
  localStoreDirs,
  autoPushDue,
  readLink,
  syncCommand,
};

// Path-based entrypoint check (require.main === module is flagged by SonarCloud S3403).
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main().then((code) => { process.exitCode = code; });
}
