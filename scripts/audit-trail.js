#!/usr/bin/env node
'use strict';
const { resolveLocalProject, projectForRecord, validProjectKey } = require('./project-identity');
function eventProject(input = {}) { return validProjectKey(input.projectKey) ? projectForRecord(input) : tenantDataScope() ? projectForRecord({ projectKey: 'unassigned' }) : resolveLocalProject(input.cwd || input.toolInput?.cwd || process.cwd()); }

const { assertScopedDataPath, tenantDataScope } = require('./feedback-scope');

/**
 * Audit Trail — OpenShell-inspired governance layer
 *
 * Records every gate decision (allow/deny/warn) into a structured audit log,
 * then auto-feeds deny/warn decisions into the ThumbGate feedback pipeline as
 * negative signal. This closes the loop: gate blocks → feedback capture →
 * prevention rule generation → stronger gates.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveFeedbackDir } = require('./feedback-paths');
const { ensureDir } = require('./fs-utils');

const AUDIT_LOG_FILENAME = 'audit-trail.jsonl';
const GATE_EVENTS_LOG_FILENAME = 'gate-events-log.jsonl';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function getAuditLogPath(options = {}) {
  return assertScopedDataPath(path.join(resolveFeedbackDir(options), AUDIT_LOG_FILENAME));
}

/**
 * Resolve the acting non-human identity for audit attribution. Sessions and
 * worktree leases export THUMBGATE_SESSION_AGENT; THUMBGATE_AGENT_ID is the
 * generic override. Null when the caller cannot be attributed — audit records
 * must never invent an identity.
 */
function resolveAuditAgentId() {
  return process.env.THUMBGATE_SESSION_AGENT
    || process.env.THUMBGATE_AGENT_ID
    || null;
}

// ---------------------------------------------------------------------------
// Agent identity store — registry + observed-agent stream
//
// Lives here (not in org-dashboard) because the gates-engine identity gate and
// audit attribution are public runtime surfaces, while org-dashboard stays out
// of the npm tarball. org-dashboard re-exports these for its Pro reporting.
// ---------------------------------------------------------------------------

const REGISTRY_FILENAME = 'agent-registry.jsonl';
const OBSERVED_FILENAME = 'observed-agents.jsonl';
const OBSERVED_COMPACT_BYTES = 512 * 1024;

function getRegistryPath(options = {}) {
  return assertScopedDataPath(path.join(resolveFeedbackDir(options), REGISTRY_FILENAME));
}

function getObservedAgentsPath(options = {}) {
  return assertScopedDataPath(path.join(resolveFeedbackDir(options), OBSERVED_FILENAME));
}

/**
 * Register an agent session. Called on MCP server startup or agent bootstrap.
 */
function registerAgent({ agentId, source, project, branch, metadata, ...options } = {}) {
  const id = agentId || `agent_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const record = {
    ...eventProject(options),
    id,
    registeredAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    source: source || 'unknown',
    project: project || (tenantDataScope() ? null : path.basename(process.cwd())),
    branch: branch || null,
    toolCalls: 0,
    gateBlocks: 0,
    gateWarns: 0,
    metadata: { lifecycleStatus: 'active', ...(metadata || {}) },
  };
  const registryPath = getRegistryPath(options);
  ensureDir(path.dirname(registryPath));
  fs.appendFileSync(registryPath, JSON.stringify(record) + '\n');
  return record;
}

/**
 * Record agent activity — called after each tool call evaluation.
 */
function recordAgentActivity(agentId, decision, options = {}) {
  const registryPath = getRegistryPath(options);
  if (!fs.existsSync(registryPath)) return;
  const lines = fs.readFileSync(registryPath, 'utf-8').trim().split('\n');
  const updated = [];
  let found = false;
  for (const line of lines) {
    try {
      const record = JSON.parse(line);
      if (record.id === agentId && !found) {
        record.lastSeenAt = new Date().toISOString();
        record.toolCalls = (record.toolCalls || 0) + 1;
        if (decision === 'deny') record.gateBlocks = (record.gateBlocks || 0) + 1;
        if (decision === 'warn') record.gateWarns = (record.gateWarns || 0) + 1;
        found = true;
      }
      updated.push(JSON.stringify(record));
    } catch {
      updated.push(line);
    }
  }
  fs.writeFileSync(registryPath, updated.join('\n') + '\n');
}

/**
 * Load all registered agent sessions.
 */
function loadAgentRegistry() {
  const registryPath = getRegistryPath();
  if (!fs.existsSync(registryPath)) return [];
  const raw = fs.readFileSync(registryPath, 'utf-8').trim();
  if (!raw) return [];
  const records = [];
  for (const line of raw.split('\n')) {
    try {
      records.push(JSON.parse(line));
    } catch {
      // Skip corrupt rows; identity checks fail open, never crash.
    }
  }
  return records;
}

/**
 * Retire an agent identity. A retired agent that keeps acting is flagged by
 * the gates-engine identity gate (deny under strict enforcement).
 */
function retireAgent(agentId, reason) {
  const registryPath = getRegistryPath();
  if (!fs.existsSync(registryPath)) return false;
  const lines = fs.readFileSync(registryPath, 'utf-8').trim().split('\n');
  const updated = [];
  let found = false;
  for (const line of lines) {
    try {
      const record = JSON.parse(line);
      if (record.id === agentId) {
        record.metadata = record.metadata || {};
        record.metadata.lifecycleStatus = 'retired';
        record.metadata.retiredAt = new Date().toISOString();
        if (reason) record.metadata.retireReason = String(reason);
        found = true;
      }
      updated.push(JSON.stringify(record));
    } catch {
      updated.push(line);
    }
  }
  if (found) fs.writeFileSync(registryPath, updated.join('\n') + '\n');
  return found;
}

/**
 * Record one observation of an acting agent — the producer side of shadow-AI
 * detection, called from the gates-engine evaluation path on every attributed
 * tool call. Appends are plain (never lost to a busy lock); compaction runs
 * only under the cross-process ledger lock so a concurrent agent's append can
 * never be truncated by the read-aggregate-rewrite window.
 */
function recordObservedAgent(agentId, options = {}) {
  const id = String(agentId || '').trim();
  if (!id) return null;
  const observedPath = getObservedAgentsPath(options);
  ensureDir(path.dirname(observedPath));
  const event = { ...eventProject(options), id, seenAt: new Date().toISOString() };
  fs.appendFileSync(observedPath, JSON.stringify(event) + '\n');
  try {
    if (fs.statSync(observedPath).size > OBSERVED_COMPACT_BYTES) {
      const { withFileLedgerLock } = require('./file-ledger-lock');
      withFileLedgerLock(observedPath + '.lock', () => {
        const compacted = loadObservedAgents(options)
          .map((row) => JSON.stringify(row))
          .join('\n');
        fs.writeFileSync(observedPath, compacted + '\n');
      });
    }
  } catch {
    // Busy lock or read error: skip compaction, never drop the observation.
  }
  return event;
}

/**
 * Aggregate observation events into one row per agent id:
 * { id, firstSeenAt, lastSeenAt, observations }.
 */
function loadObservedAgents(options = {}) {
  const observedPath = getObservedAgentsPath(options);
  if (!fs.existsSync(observedPath)) return [];
  const byId = new Map();
  const raw = fs.readFileSync(observedPath, 'utf-8').trim();
  if (!raw) return [];
  for (const line of raw.split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const id = String(event.id || '').trim();
    if (!id) continue;
    const seenAt = event.seenAt || event.lastSeenAt || new Date().toISOString();
    const descriptor = projectForRecord(event);
    const key = descriptor.projectKey + ':' + id;
    const row = byId.get(key) || {
      ...descriptor,
      id,
      firstSeenAt: event.firstSeenAt || seenAt,
      lastSeenAt: seenAt,
      observations: 0,
    };
    if (seenAt < row.firstSeenAt) row.firstSeenAt = seenAt;
    if (seenAt > row.lastSeenAt) row.lastSeenAt = seenAt;
    row.observations += Number(event.observations) > 0 ? Number(event.observations) : 1;
    byId.set(key, row);
  }
  return [...byId.values()];
}


// ---------------------------------------------------------------------------
// Core audit record
// ---------------------------------------------------------------------------

/**
 * @param {object} params
 * @param {string} params.toolName   — tool that was evaluated
 * @param {object} params.toolInput  — the tool input payload
 * @param {string} params.decision   — 'allow' | 'deny' | 'warn'
 * @param {string} [params.gateId]   — which gate matched (null for allow)
 * @param {string} [params.message]  — gate message
 * @param {string} [params.severity] — gate severity
 * @param {number} [params.latencyMs] — tool execution time in milliseconds
 * @param {string} [params.source]   — 'gates-engine' | 'secret-guard' | 'mcp-policy' | 'profile-router' | 'tool-latency'
 * @returns {object} the stored audit record
 */
function recordAuditEvent(params = {}) {
  if (process.env.THUMBGATE_SANDBOX_EVAL === '1' || params.dryRun) {
    return { id: 'audit_sandbox', decision: params.decision || 'allow', _sandbox: true };
  }
  let logPath = getAuditLogPath(params);
  let writable = true;
  try {
    ensureDir(path.dirname(logPath));
  } catch (err) {
    if (err && (err.code === 'EACCES' || err.code === 'EROFS' || err.code === 'EPERM')) {
      const fallbackPath = path.join(require('os').homedir(), '.thumbgate', path.basename(logPath));
      try {
        ensureDir(path.dirname(fallbackPath));
        logPath = fallbackPath;
      } catch {
        writable = false;
      }
    } else {
      throw err;
    }
  }
  const record = {
    ...eventProject(params),
    id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    toolName: params.toolName || 'unknown',
    toolInput: sanitizeToolInput(params.toolInput || {}),
    // AGENT-3667 item Q: enough to rebuild a decision later. Each is null when the caller did not declare it.
    sessionId: auditSessionId(params),
    host: auditHost(params),
    catalogHash: gateCatalogHash(params.configPath),
    model: auditModel(params),
    thumbgateVersion: auditToolVersion(),
    agentId: params.agentId || resolveAuditAgentId(),
    decision: params.decision || 'allow',
    gateId: params.gateId || null,
    message: params.message || null,
    severity: params.severity || null,
    latencyMs: typeof params.latencyMs === 'number' ? params.latencyMs : null,
    source: params.source || 'gates-engine',
    // What the caller actually got for a deny, after warn-by-default. Absent when the writer did not know.
    ...(params.enforcedDecision ? { enforcedDecision: params.enforcedDecision } : {}),
  };

  // Typed override payload (see scripts/override-audit.js). Carried verbatim so
  // an override is filterable by decision === 'override' rather than having to
  // be inferred from toolName, which cannot distinguish it from a normal call.
  if (params.override && typeof params.override === 'object') {
    record.override = params.override;
  }

  // Safe stringify, the hash chain and the append live in appendChained: evaluation + audit must not throw.
  if (!writable) return record;
  const stored = appendChained(logPath, record);
  try { require('./otel-exporter').maybeExportAuditRecord(stored, process.env, { queueDir: path.dirname(logPath) }); } catch {}
  // Intermediate events run on the timeout path too. Leave expensive maintenance to the regular writer.
  if (record.source === 'security-baseline') return stored;
  if (interventionPolicyStale(path.dirname(logPath))) {
    try {
      const { trainAndPersistInterventionPolicy } = require('./intervention-policy');
      // Strict mode can deny on the learned score, so it keeps the standard (8 MiB) window rather than the small
      // hook-path one that old negatives fall out of within minutes.
      let strict = false;
      try { strict = require('./gates-engine').isStrictEnforcement(); } catch { /* keep the small window */ }
      trainAndPersistInterventionPolicy(path.dirname(logPath), strict ? {} : { maxBytes: 2 * 1024 * 1024, maxEntries: 5000 });
    } catch {
      // Keep audit recording resilient even if the learned policy refresh fails.
    }
    // A store past 256 MiB is archived in the background, at most once a day (scripts/store-retention.js).
    try { require('./store-retention').maybeAutoCompact({ dir: path.dirname(logPath) }); } catch { /* never block an audit write */ }
  }
  return stored;
}

// Retraining used to read up to 64 MiB of history (now 8 MiB, or 2 MiB inline outside strict mode). It ran on every audited tool call, inside the
// PreToolUse hook, so a long history slowed every tool call. One new row barely moves the model,
// so it is refreshed at most once per window (default 5 minutes) and right away when missing.
const DEFAULT_POLICY_RETRAIN_MS = 5 * 60 * 1000;
function interventionPolicyStale(feedbackDir, now = Date.now()) {
  const configured = Number(process.env.THUMBGATE_POLICY_RETRAIN_MS);
  const windowMs = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_POLICY_RETRAIN_MS;
  if (windowMs === 0) return true;
  try {
    const stat = fs.statSync(path.join(resolveFeedbackDir({ feedbackDir }), 'intervention-policy.json'));
    return now - stat.mtimeMs >= windowMs;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Tamper-evident hash chain (prevHash / entryHash)
//
// Each new line carries prevHash (the previous line's entryHash, or null for the first chained line) and
// entryHash = sha256(prevHash + "\n" + the line's JSON without entryHash). `thumbgate audit-verify` re-walks the file.
// Detects: an edited line, a deleted or inserted line in the middle, reordered lines.
// Does NOT detect: truncating the end of the file, or rewriting the whole file with a fresh valid chain. Anchor the
// last entryHash somewhere the agent cannot write if you need that. Lines written before this feature carry no
// hashes and are skipped as legacy; once chained lines start, an unchained line is a failure.
// ---------------------------------------------------------------------------

function chainHash(prevHash, record) {
  const { entryHash, ...rest } = record; // eslint-disable-line no-unused-vars
  return crypto.createHash('sha256').update(`${prevHash || ''}\n${JSON.stringify(rest)}`).digest('hex');
}

function lastEntryHash(logPath) {
  let fd;
  try {
    fd = fs.openSync(logPath, 'r');
    const size = fs.fstatSync(fd).size;
    if (!size) return null;
    // Read a window from the end and double it until it holds one complete last record (or the whole file).
    for (let len = 64 * 1024; ; len *= 2) {
      const take = Math.min(size, len);
      const buf = Buffer.alloc(take);
      fs.readSync(fd, buf, 0, take, size - take);
      const lines = buf.toString('utf8').split('\n');
      const completeFrom = take < size ? 1 : 0; // when the window starts mid-file, its first fragment is partial
      for (let i = lines.length - 1; i >= completeFrom; i -= 1) {
        if (!lines[i]) continue;
        try { const r = JSON.parse(lines[i]); return r && r.entryHash ? r.entryHash : null; } catch { /* torn last line: try the one before */ }
      }
      if (take >= size || len >= 256 * 1024 * 1024) return null;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/** One chained line. Hashing and serializing share one fallback, so an unserializable tool input (BigInt, cycle) never throws. */
function chainLine(prevHash, record) {
  const build = (rec) => {
    const chained = { ...rec, prevHash };
    chained.entryHash = chainHash(prevHash, chained);
    return { chained, line: JSON.stringify(chained) };
  };
  try { return build(record); } catch (err) {
    return build({ ...record, toolInput: { _unserializable: true, reason: String(err.message || err).slice(0, 120) } });
  }
}

/**
 * Appends one record to the audit log with prevHash/entryHash, under a lock so parallel hooks keep one chain. A lock
 * older than 1 s is treated as abandoned. If the lock still cannot be taken after about 3 s the event is written anyway
 * for ordinary events. Two writers can then share a predecessor and `audit-verify` reports a
 * break. That is a false alarm in a rare race, never a missed edit.
 */
function appendChained(logPath, record) {
  const lock = `${logPath}.lock`;
  let held = false;
  for (let i = 0; i < 600 && !held; i += 1) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); held = true; } catch {
      // Drop this optional stage row rather than spin, remove a lock or write an unchained event.
      if (record.source === 'security-baseline') return null;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 1000) fs.unlinkSync(lock); } catch { /* raced */ }
      const until = Date.now() + 5; while (Date.now() < until) { /* brief spin */ }
    }
  }
  try {
    const { chained, line } = chainLine(lastEntryHash(logPath), record);
    fs.appendFileSync(logPath, `${line}\n`);
    return chained;
  } finally {
    if (held) try { fs.unlinkSync(lock); } catch { /* ignore */ }
  }
}

/** Walks the file. Returns { ok, lines, chained, legacy, errors:[{line, reason}] }. Never throws. */
function verifyAuditChain(logPath) {
  const result = { ok: true, file: logPath, lines: 0, chained: 0, legacy: 0, errors: [] };
  let raw;
  try { raw = fs.readFileSync(logPath, 'utf8'); } catch (err) {
    result.ok = false; result.errors.push({ line: 0, reason: `cannot read file: ${err.message}` }); return result;
  }
  let prev = null;
  let started = false;
  raw.split('\n').forEach((text, idx) => {
    if (!text.trim()) return;
    result.lines += 1;
    const n = idx + 1;
    let rec;
    try { rec = JSON.parse(text); } catch { result.errors.push({ line: n, reason: 'line is not valid JSON' }); return; }
    if (!rec || typeof rec.entryHash !== 'string') {
      if (started) result.errors.push({ line: n, reason: 'line has no entryHash after the chain started' });
      else result.legacy += 1;
      return;
    }
    if (!started) { started = true; if (rec.prevHash !== null) result.errors.push({ line: n, reason: 'first chained line must have prevHash null' }); }
    else if (rec.prevHash !== prev) result.errors.push({ line: n, reason: 'prevHash does not match the previous line (line deleted, inserted or reordered)' });
    if (chainHash(rec.prevHash, rec) !== rec.entryHash) result.errors.push({ line: n, reason: 'entryHash does not match the line content (line edited)' });
    result.chained += 1;
    prev = rec.entryHash;
  });
  result.ok = result.errors.length === 0;
  return result;
}

/** CLI: thumbgate audit-verify [--file <path>] [--json]. Exit 1 when the chain is broken. */
function auditVerifyMain(argv = []) {
  const json = argv.includes('--json');
  const fi = argv.indexOf('--file');
  const file = fi >= 0 && argv[fi + 1] ? argv[fi + 1] : getAuditLogPath();
  const r = verifyAuditChain(file);
  if (json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`${r.ok ? 'OK' : 'BROKEN'}: ${r.file}`);
    console.log(`  ${r.lines} lines, ${r.chained} chained, ${r.legacy} legacy (written before the chain, not checked)`);
    for (const e of r.errors.slice(0, 20)) console.log(`  line ${e.line}: ${e.reason}`);
    if (r.errors.length > 20) console.log(`  ... ${r.errors.length - 20} more`);
    console.log('  Not detected: truncating the end of the file, or rewriting the whole file with a fresh valid chain.');
  }
  return r.ok ? 0 : 1;
}

const KNOWN_HOSTS = new Set(['claude-code', 'cursor', 'codex', 'gemini-cli', 'cline', 'opencode', 'amp']);

// The hook payload's session id, carried through the async gate evaluation so deny rows written by deep call sites
// (secret guard, floors) name the session too, without every one of them passing it. Per call, safe under concurrency.
const { AsyncLocalStorage } = require('async_hooks');
const auditSessionScope = new AsyncLocalStorage();
function runWithAuditSession(sessionId, fn) {
  const id = sessionId ? String(sessionId) : null;
  return id ? auditSessionScope.run({ sessionId: id }, fn) : fn();
}

function auditSessionId(params = {}) {
  const raw = params.sessionId || params.session_id || (auditSessionScope.getStore() || {}).sessionId || process.env.THUMBGATE_SESSION_ID || process.env.CLAUDE_SESSION_ID || null;
  return raw ? String(raw).slice(0, 120) : null;
}

/** The host that sent the call, only when it declared itself (adapter field or THUMBGATE_HOST). Never guessed here. */
function auditHost(params = {}) {
  const raw = String(params.host || process.env.THUMBGATE_HOST || '').trim().toLowerCase();
  return KNOWN_HOSTS.has(raw) ? raw : null;
}

/** The model that drove the call, only when declared (adapter field, THUMBGATE_AGENT_MODEL or ANTHROPIC_MODEL). Never guessed. */
function auditModel(params = {}) {
  const raw = String(params.model || process.env.THUMBGATE_AGENT_MODEL || process.env.ANTHROPIC_MODEL || '').trim();
  return raw ? raw.slice(0, 120) : null;
}

let versionCache;
/** The ThumbGate version that wrote the row, so an auditor can tie a decision to the code that made it. */
function auditToolVersion() {
  if (versionCache === undefined) {
    try { versionCache = require('../package.json').version || null; } catch { versionCache = null; }
  }
  return versionCache;
}

let catalogCache = { key: '', hash: null };

/** First 12 hex chars of the sha256 of the gate config in force, so an auditor knows which rule text decided. */
function gateCatalogHash(configPath) {
  try {
    const file = configPath || process.env.THUMBGATE_GATES_CONFIG || path.join(__dirname, '..', 'config', 'gates', 'default.json');
    const stat = fs.statSync(file);
    const key = `${file}:${stat.mtimeMs}:${stat.size}`;
    if (catalogCache.key !== key) catalogCache = { key, hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12) };
    return catalogCache.hash;
  } catch {
    return null;
  }
}

function redactAuditString(value) {
  try {
    return require('./secret-redaction').redactSecrets(value);
  } catch {
    return value;
  }
}

/**
 * Strip secrets and large payloads from tool input before audit storage.
 * Drop circular references so JSON.stringify never throws mid-gate evaluation.
 */
function sanitizeToolInput(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return {};
  const safe = {};
  const MAX_VALUE_LEN = 200;
  const seen = new WeakSet();

  for (const [key, value] of Object.entries(toolInput)) {
    if (typeof value === 'string') {
      // Never log content/new_string/old_string verbatim — could contain secrets
      if (['content', 'new_string', 'old_string'].includes(key)) {
        safe[key] = `[redacted:${value.length} chars]`;
      } else {
        const redacted = redactAuditString(value);
        safe[key] = redacted.length > MAX_VALUE_LEN
          ? redacted.slice(0, MAX_VALUE_LEN) + '...'
          : redacted;
      }
    } else if (value && typeof value === 'object') {
      if (seen.has(value)) {
        safe[key] = '[Circular]';
        continue;
      }
      seen.add(value);
      try {
        safe[key] = JSON.parse(JSON.stringify(value, getCircularReplacer()));
      } catch {
        safe[key] = `[unserializable:${typeof value}]`;
      }
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

function getCircularReplacer() {
  const seen = new WeakSet();
  return function circularReplacer(_key, value) {
    if (value && typeof value === 'object') {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
    }
    return value;
  };
}

// ---------------------------------------------------------------------------
// Auto-feedback from audit events
// ---------------------------------------------------------------------------

/**
 * Converts deny/warn audit events into a separate gate-events log.
 *
 * IMPORTANT: Gate denials are NOT user feedback. Writing them to the main
 * feedback-log.jsonl inflated user-facing stats ~18x (1,943 synthetic entries
 * vs ~300 real). Gate events are now logged to gate-events-log.jsonl for
 * internal analytics only — they never pollute thumbs-up/thumbs-down counts.
 */
function auditToFeedback(auditRecord, options = {}) {
  if (!auditRecord || auditRecord._sandbox || process.env.THUMBGATE_SANDBOX_EVAL === '1') return null;
  if (auditRecord.decision === 'allow') return null;

  try {
    const { getFeedbackPaths } = require('./feedback-paths');
    const { FEEDBACK_DIR } = getFeedbackPaths(options);
    const gateLogPath = path.join(FEEDBACK_DIR, GATE_EVENTS_LOG_FILENAME);
    ensureDir(path.dirname(gateLogPath));
    const entry = {
      ...projectForRecord(auditRecord),
      id: `gate_${crypto.randomUUID()}`,
      gateId: auditRecord.gateId,
      decision: auditRecord.decision,
      toolName: auditRecord.toolName,
      message: auditRecord.message || null,
      source: auditRecord.source || null,
      timestamp: new Date().toISOString(),
    };
    fs.appendFileSync(gateLogPath, JSON.stringify(entry) + '\n');
    return entry;
  } catch {
    // Gate event logging failure should never break the audit trail
    return null;
  }
}

// ---------------------------------------------------------------------------
// Read / query audit log
// ---------------------------------------------------------------------------

function readAuditLog(logPath) {
  const p = assertScopedDataPath(logPath || getAuditLogPath());
  if (!fs.existsSync(p)) return [];
  const raw = fs.readFileSync(p, 'utf-8').trim();
  if (!raw) return [];
  return raw.split('\n').map(line => {
    try { return JSON.parse(line); }
    catch { return null; }
  }).filter(Boolean);
}

function auditStats(logPath) {
  const entries = readAuditLog(logPath);
  const stats = { total: entries.length, allow: 0, deny: 0, warn: 0, byGate: {}, bySource: {} };

  for (const entry of entries) {
    stats[entry.decision] = (stats[entry.decision] || 0) + 1;
    if (entry.gateId) {
      if (!stats.byGate[entry.gateId]) stats.byGate[entry.gateId] = { deny: 0, warn: 0, allow: 0 };
      stats.byGate[entry.gateId][entry.decision] = (stats.byGate[entry.gateId][entry.decision] || 0) + 1;
    }
    if (entry.source) {
      stats.bySource[entry.source] = (stats.bySource[entry.source] || 0) + 1;
    }
  }

  return stats;
}

// ---------------------------------------------------------------------------
// Skill Adherence Measurement (M2.7-inspired)
// ---------------------------------------------------------------------------

/**
 * Computes skill adherence rate per tool from audit trail data.
 * Adherence = allow / (allow + deny + warn) per tool.
 * M2.7 tracks "97% skill adherence across 40+ skills" — this gives us the same metric.
 *
 * @param {string} [logPath]
 * @returns {{ overall: number, byTool: Object<string, { allow: number, deny: number, warn: number, adherence: number }>, totalTools: number }}
 */
function skillAdherence(logPath) {
  const entries = readAuditLog(logPath);
  const byTool = {};

  for (const entry of entries) {
    const tool = entry.toolName || 'unknown';
    if (!byTool[tool]) byTool[tool] = { allow: 0, deny: 0, warn: 0 };
    byTool[tool][entry.decision] = (byTool[tool][entry.decision] || 0) + 1;
  }

  let totalAllow = 0;
  let totalAll = 0;
  for (const [, counts] of Object.entries(byTool)) {
    const all = counts.allow + counts.deny + counts.warn;
    counts.adherence = all > 0 ? Math.round((counts.allow / all) * 10000) / 100 : 100;
    totalAllow += counts.allow;
    totalAll += all;
  }

  return {
    overall: totalAll > 0 ? Math.round((totalAllow / totalAll) * 10000) / 100 : 100,
    byTool,
    totalTools: Object.keys(byTool).length,
  };
}

// ---------------------------------------------------------------------------
// Deny-triggered self-heal (M2.7 self-evolution loop)
// ---------------------------------------------------------------------------

/**
 * Checks if recent audit denials exceed a threshold, triggering autonomous self-heal.
 * This closes the M2.7-inspired loop: audit deny → self-heal → eval → keep/revert.
 *
 * @param {object} [opts]
 * @param {number} [opts.windowMs=300000] — lookback window (default 5 min)
 * @param {number} [opts.denyThreshold=3] — denials in window to trigger heal
 * @param {string} [opts.logPath]
 * @returns {{ triggered: boolean, recentDenials: number, threshold: number, healResult?: object }}
 */
function evaluateSelfHealTrigger(opts = {}) {
  const windowMs = opts.windowMs || 5 * 60 * 1000;
  const denyThreshold = opts.denyThreshold || 3;
  const entries = readAuditLog(opts.logPath);
  const cutoff = Date.now() - windowMs;

  const recentDenials = entries.filter(e =>
    e.source !== 'security-baseline' && e.decision === 'deny' && new Date(e.timestamp).getTime() > cutoff
  );

  if (recentDenials.length < denyThreshold) {
    return { triggered: false, recentDenials: recentDenials.length, threshold: denyThreshold };
  }

  // Threshold exceeded — trigger self-heal
  let healResult = null;
  try {
    const { runSelfHeal } = require('./self-heal');
    const uniqueGates = [...new Set(recentDenials.map(d => d.gateId).filter(Boolean))];
    healResult = runSelfHeal({
      reason: `audit-trail: ${recentDenials.length} denials in ${windowMs / 1000}s (gates: ${uniqueGates.join(', ')})`,
    });
  } catch {
    healResult = { error: 'self-heal module unavailable' };
  }

  return {
    triggered: true,
    recentDenials: recentDenials.length,
    threshold: denyThreshold,
    gates: [...new Set(recentDenials.map(d => d.gateId).filter(Boolean))],
    healResult,
  };
}

// ---------------------------------------------------------------------------
// Semantic cache threshold auto-tuning
// ---------------------------------------------------------------------------

const CACHE_TUNE_STATE_FILENAME = 'cache-tune-state.json';

/**
 * Auto-tunes THUMBGATE_SEMANTIC_CACHE_THRESHOLD based on audit trail feedback.
 * If deny rate is high → tighten cache (raise threshold, fewer false hits).
 * If deny rate is low → loosen cache (lower threshold, more cache hits).
 *
 * @param {string} [logPath]
 * @returns {{ currentThreshold: number, recommendedThreshold: number, denyRate: number, applied: boolean }}
 */
function tuneCacheThreshold(logPath) {
  const outcomes = readAuditLog(logPath).filter(entry => entry.source !== 'security-baseline');
  const total = outcomes.length;
  const denyRate = outcomes.filter(entry => entry.decision === 'deny').length / (total || 1);

  const currentThreshold = parseFloat(process.env.THUMBGATE_SEMANTIC_CACHE_THRESHOLD || '0.7');
  const MIN_THRESHOLD = 0.5;
  const MAX_THRESHOLD = 0.95;
  const STEP = 0.02;

  // High deny rate (>20%) → agent is hitting gates often → tighten cache to reduce hallucinated recalls
  // Low deny rate (<5%) → agent is compliant → loosen cache for more hits and cost savings
  let recommended = currentThreshold;
  if (denyRate > 0.20) {
    recommended = Math.min(currentThreshold + STEP, MAX_THRESHOLD);
  } else if (denyRate < 0.05 && total > 10) {
    recommended = Math.max(currentThreshold - STEP, MIN_THRESHOLD);
  }
  recommended = Math.round(recommended * 100) / 100;

  // Persist tuning state
  const statePath = path.join(path.dirname(getAuditLogPath()), CACHE_TUNE_STATE_FILENAME);
  const tuneRecord = {
    timestamp: new Date().toISOString(),
    currentThreshold,
    recommendedThreshold: recommended,
    denyRate: Math.round(denyRate * 10000) / 100,
    totalEvents: total,
  };

  try {
    ensureDir(path.dirname(statePath));
    fs.writeFileSync(statePath, JSON.stringify(tuneRecord, null, 2) + '\n');
  } catch { /* non-critical */ }

  return {
    currentThreshold,
    recommendedThreshold: recommended,
    denyRate: Math.round(denyRate * 10000) / 100,
    applied: recommended !== currentThreshold,
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  runWithAuditSession,
  interventionPolicyStale,
  recordAuditEvent,
  verifyAuditChain,
  auditVerifyMain,
  auditToFeedback,
  readAuditLog,
  registerAgent,
  recordAgentActivity,
  loadAgentRegistry,
  retireAgent,
  recordObservedAgent,
  loadObservedAgents,
  getRegistryPath,
  getObservedAgentsPath,
  REGISTRY_FILENAME,
  OBSERVED_FILENAME,
  auditStats,
  latencyStats,
  skillAdherence,
  evaluateSelfHealTrigger,
  tuneCacheThreshold,
  getAuditLogPath,
  exportAuditLines,
  gateCatalogHash,
  sanitizeToolInput,
  AUDIT_LOG_FILENAME,
  GATE_EVENTS_LOG_FILENAME,
  CACHE_TUNE_STATE_FILENAME,
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/**
 * Compute latency statistics from audit trail entries that have latencyMs.
 * @param {string} [logPath]
 * @returns {{ count: number, avgMs: number, p50Ms: number, p95Ms: number, p99Ms: number, maxMs: number, slowest: Array }}
 */
function latencyStats(logPath) {
  const entries = readAuditLog(logPath);
  const withLatency = entries.filter(e => typeof e.latencyMs === 'number');
  if (withLatency.length === 0) return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, slowest: [] };

  const sorted = withLatency.map(e => e.latencyMs).sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const percentile = (arr, p) => arr[Math.min(Math.ceil(arr.length * p) - 1, arr.length - 1)];

  // Per-tool breakdown
  const byTool = {};
  for (const e of withLatency) {
    const tool = e.toolName || 'unknown';
    if (!byTool[tool]) byTool[tool] = [];
    byTool[tool].push(e.latencyMs);
  }
  const toolStats = {};
  for (const [tool, latencies] of Object.entries(byTool)) {
    const s = latencies.sort((a, b) => a - b);
    toolStats[tool] = {
      count: s.length,
      avgMs: Math.round(s.reduce((a, b) => a + b, 0) / s.length),
      p95Ms: percentile(s, 0.95),
      maxMs: s[s.length - 1],
    };
  }

  // Top 5 slowest calls
  const slowest = withLatency
    .sort((a, b) => b.latencyMs - a.latencyMs)
    .slice(0, 5)
    .map(e => ({ tool: e.toolName, latencyMs: e.latencyMs, timestamp: e.timestamp }));

  return {
    count: sorted.length,
    avgMs: Math.round(sum / sorted.length),
    p50Ms: percentile(sorted, 0.50),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: sorted[sorted.length - 1],
    byTool: toolStats,
    slowest,
  };
}

const VERDICTS = { allow: 'allow', deny: 'deny', approve: 'ask', warn: 'warn', log: 'log', override: 'override' };

/**
 * One JSON Lines row per gate decision, for an auditor (AGENT-3667 item Q). The stored row is passed through
 * unchanged; `verdict` (approve is shown as "ask") and `reason` (the gate message) are added so a reader does not
 * need to know our internal names.
 */
function exportAuditLines(entries, filter = {}) {
  const since = filter.since ? Date.parse(filter.since) : null;
  const wanted = filter.verdict ? String(filter.verdict).toLowerCase() : null;
  const rows = [];
  for (const entry of entries) {
    const verdict = VERDICTS[entry.decision] || entry.decision || 'unknown';
    if (wanted && verdict !== wanted) continue;
    if (since && !(Date.parse(entry.timestamp) >= since)) continue;
    rows.push(JSON.stringify({ ...entry, verdict, reason: entry.message || entry.reason || null }));
  }
  return filter.limit > 0 ? rows.slice(-filter.limit) : rows;
}

function optionValue(args, name) {
  const at = args.indexOf(name);
  return at !== -1 && args[at + 1] && !args[at + 1].startsWith('--') ? args[at + 1] : null;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--export')) {
    const rows = exportAuditLines(readAuditLog(optionValue(args, '--file') || undefined), {
      since: optionValue(args, '--since'),
      verdict: optionValue(args, '--verdict'),
      limit: Number(optionValue(args, '--limit')) || 0,
    });
    if (rows.length) process.stdout.write(`${rows.join('\n')}\n`);
  } else if (args.includes('--stats')) {
    console.log(JSON.stringify(auditStats(), null, 2));
  } else if (args.includes('--adherence')) {
    console.log(JSON.stringify(skillAdherence(), null, 2));
  } else if (args.includes('--self-heal')) {
    console.log(JSON.stringify(evaluateSelfHealTrigger(), null, 2));
  } else if (args.includes('--tune-cache')) {
    console.log(JSON.stringify(tuneCacheThreshold(), null, 2));
  } else if (args.includes('--latency')) {
    console.log(JSON.stringify(latencyStats(), null, 2));
  } else {
    const entries = readAuditLog();
    const adherence = skillAdherence();
    console.log(`Audit trail: ${entries.length} entries`);
    const stats = auditStats();
    console.log(`  allow: ${stats.allow}  warn: ${stats.warn}  deny: ${stats.deny}`);
    console.log(`  skill adherence: ${adherence.overall}% across ${adherence.totalTools} tools`);
    const lat = latencyStats();
    if (lat.count > 0) {
      console.log(`  latency: avg=${lat.avgMs}ms  p95=${lat.p95Ms}ms  max=${lat.maxMs}ms  (${lat.count} samples)`);
    }
  }
}
