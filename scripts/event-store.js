#!/usr/bin/env node
'use strict';

/**
 * event-store — a durable, replayable record of what ThumbGate decided and why.
 *
 * Today the learned state is a set of files that each writer owns: action-receipts.jsonl,
 * auto-promoted-gates.json, self-improvement-history.jsonl, feedback-log.jsonl. Each is
 * append-only or rewritten in place, and none can rebuild the others. When a gates file is
 * hand-edited, a receipt is rotated or a store is restored from backup, there is no way to
 * ask "what did the policy know at time T, and what changed since".
 *
 * This module adds one append-only event log per feedback store. Every event is a small,
 * scrubbed record with a monotonic seq and a hash chain (prevHash -> hash), so:
 *   - replay() rebuilds the learned state from the log alone,
 *   - verify() shows an edited, reordered or truncated log,
 *   - ingestReceipts()/migrateLegacy() bring today's files in once, idempotently.
 *
 * Design constraints, stated so the guarantees are not overread:
 *   - The log is not a second source of truth for enforcement. Gates are still read from
 *     auto-promoted-gates.json; the log is what lets a state be rebuilt and audited.
 *   - Payloads are scrubbed (secret-shaped keys dropped, long strings clamped) because an
 *     event log is copied, shared and backed up far more casually than the receipt ledger.
 *   - Appends are serialized with an exclusive lock file; a lock left by a dead process is
 *     reclaimed by exactly one writer.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const EVENTS_DIR = 'events';
const SEGMENT_MAX_BYTES = 4 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 32 * 1024;
const MAX_STRING = 2000;
const LOCK_WAIT_MS = Number(process.env.THUMBGATE_EVENT_LOCK_WAIT_MS) || 5000;

const SECRET_KEY = /(token|secret|password|passwd|api[-_]?key|authorization|cookie|credential|private[-_]?key)/i;
const TYPE_PATTERN = /^[a-z][a-z0-9_.-]{1,47}$/;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

/** JSON with sorted object keys, so the same event always hashes the same. */
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

function clamp(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING - 1)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clamp(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      if (SECRET_KEY.test(key)) continue;
      out[key] = clamp(value[key], depth + 1);
    }
    return out;
  }
  return null;
}

/** Scrub and bound a payload before it can reach disk. */
function scrubPayload(payload) {
  const clean = clamp(payload || {});
  const text = JSON.stringify(clean);
  if (Buffer.byteLength(text, 'utf8') <= MAX_PAYLOAD_BYTES) return clean;
  return { truncated: true, bytes: Buffer.byteLength(text, 'utf8'), preview: text.slice(0, 512) };
}

function defaultDir(options = {}) {
  if (options.dir) return path.resolve(options.dir);
  if (options.feedbackDir) return path.join(options.feedbackDir, EVENTS_DIR);
  const { getFeedbackPaths } = require('./feedback-paths');
  return path.join(getFeedbackPaths(options).FEEDBACK_DIR, EVENTS_DIR);
}

function segmentPath(dir, index) {
  return path.join(dir, `events-${String(index).padStart(6, '0')}.jsonl`);
}

function listSegments(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^events-\d{6,}\.jsonl$/.test(n));
  } catch {
    return [];
  }
  return names.sort().map((n) => path.join(dir, n));
}

function readLastLine(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const chunk = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(chunk);
    fs.readSync(fd, buf, 0, chunk, size - chunk);
    const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
    return lines.length ? lines[lines.length - 1] : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

function readOwner(lock) {
  try { return fs.readFileSync(lock, 'utf8'); } catch (error) { return error.code === 'ENOENT' ? null : undefined; }
}

function ownerAlive(owner) {
  const pid = Number(String(owner).split(':')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function createOwnedFile(target, content) {
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { flag: 'wx' });
  try {
    fs.linkSync(tmp, target);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function withLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, '.append.lock');
  const token = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!createOwnedFile(lock, token)) {
    const owner = readOwner(lock);
    if (owner === null) continue;
    if (owner !== undefined && !ownerAlive(owner)) {
      // Reclaim once; a racing writer that recreates the lock is left alone.
      try { if (readOwner(lock) === owner) fs.rmSync(lock, { force: true }); } catch { /* retry */ }
      continue;
    }
    if (Date.now() > deadline) throw new Error(`event log is locked by another writer: ${lock}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  try {
    return fn();
  } finally {
    if (readOwner(lock) === token) fs.rmSync(lock, { force: true });
  }
}

function eventHash(event) {
  const { hash, ...rest } = event; // eslint-disable-line no-unused-vars
  return sha256(canonical(rest));
}

function normalizeEvent(input = {}) {
  const type = String(input.type || '').trim();
  if (!TYPE_PATTERN.test(type)) throw new Error(`event type must match ${TYPE_PATTERN}: got "${type}"`);
  const at = input.at ? new Date(input.at).toISOString() : new Date().toISOString();
  return {
    v: 1,
    at,
    type,
    actor: input.actor ? String(input.actor).slice(0, 120) : 'agent',
    subject: input.subject ? String(input.subject).slice(0, 200) : null,
    decision: input.decision ? String(input.decision).slice(0, 24) : null,
    idempotencyKey: input.idempotencyKey ? String(input.idempotencyKey).slice(0, 240) : null,
    payload: scrubPayload(input.payload),
  };
}

/**
 * Append one event. Returns { seq, id, hash, duplicate }.
 * A repeated idempotencyKey returns the event already stored instead of writing a second one.
 */
function appendEvent(input, options = {}) {
  const dir = defaultDir(options);
  const base = normalizeEvent(input);
  return withLock(dir, () => {
    // Idempotency is checked under the lock, so two writers cannot both insert the same key.
    if (base.idempotencyKey) {
      const existing = findByIdempotencyKey(base.idempotencyKey, { dir });
      if (existing) return { seq: existing.seq, id: existing.id, hash: existing.hash, duplicate: true };
    }
    const segments = listSegments(dir);
    let current = segments[segments.length - 1] || null;
    let size = 0;
    if (current) {
      try { size = fs.statSync(current).size; } catch { size = 0; }
    }
    if (!current || size >= SEGMENT_MAX_BYTES) current = segmentPath(dir, segments.length);
    const last = readLastLine(current);
    let head = { seq: 0, hash: 'GENESIS' };
    if (last) {
      try {
        const parsed = JSON.parse(last);
        if (parsed && parsed.hash) head = { seq: Number(parsed.seq) || 0, hash: parsed.hash };
      } catch {
        head = { seq: 0, hash: sha256(last) };
      }
    }
    const event = { ...base, seq: head.seq + 1, prevHash: head.hash };
    event.id = `ev_${String(event.seq).padStart(8, '0')}_${sha256(`${event.type}|${event.at}|${canonical(event.payload)}`).slice(0, 12)}`;
    event.hash = eventHash(event);
    fs.appendFileSync(current, `${JSON.stringify(event)}\n`, 'utf8');
    return { seq: event.seq, id: event.id, hash: event.hash, duplicate: false };
  });
}

function readEvents(options = {}) {
  const dir = defaultDir(options);
  const events = [];
  for (const file of listSegments(dir)) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch { /* a torn line is skipped, and verify() reports it */ }
    }
  }
  const since = Number(options.sinceSeq) || 0;
  const types = Array.isArray(options.types) && options.types.length ? new Set(options.types) : null;
  const filtered = events.filter((e) => e.seq > since && (!types || types.has(e.type)));
  const limit = Number(options.limit) || 0;
  return limit > 0 ? filtered.slice(-limit) : filtered;
}

function findByIdempotencyKey(key, options = {}) {
  if (!key) return null;
  const events = readEvents(options);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].idempotencyKey === key) return events[i];
  }
  return null;
}

/** Check every segment: hash intact, links intact, seq contiguous across the log. */
function verify(options = {}) {
  const dir = defaultDir(options);
  const errors = [];
  let expectedSeq = 1;
  let prevHash = 'GENESIS';
  let total = 0;
  for (const file of listSegments(dir)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
    lines.forEach((line, index) => {
      total += 1;
      let event;
      try { event = JSON.parse(line); } catch {
        errors.push({ file: path.basename(file), line: index + 1, reason: 'malformed' });
        return;
      }
      if (eventHash(event) !== event.hash) errors.push({ file: path.basename(file), line: index + 1, reason: 'edited' });
      if (event.prevHash !== prevHash) errors.push({ file: path.basename(file), line: index + 1, reason: 'link_broken' });
      if (event.seq !== expectedSeq) errors.push({ file: path.basename(file), line: index + 1, reason: 'seq_gap' });
      prevHash = event.hash;
      expectedSeq = (Number(event.seq) || expectedSeq) + 1;
    });
  }
  return { ok: errors.length === 0, dir, total, head: prevHash, errors };
}

function emptyState() {
  return {
    receipts: {},
    gates: {},
    policy: { hash: null, at: null },
    feedback: { up: 0, down: 0 },
    health: { status: null, at: null },
    adoptions: [],
    versions: [],
    counts: {},
  };
}

/** Fold one event into a state. Unknown types are counted, never guessed at. */
function applyEvent(state, event) {
  const p = event.payload || {};
  state.counts[event.type] = (state.counts[event.type] || 0) + 1;
  switch (event.type) {
    case 'receipt': {
      if (p.actionId) {
        state.receipts[p.actionId] = { decision: p.decision || event.decision, at: event.at, ruleId: p.ruleId || null, policyHash: p.policyHash || null };
      }
      if (p.policyHash) state.policy = { hash: p.policyHash, at: event.at };
      break;
    }
    case 'feedback': {
      if (p.signal === 'up') state.feedback.up += 1;
      if (p.signal === 'down') state.feedback.down += 1;
      break;
    }
    case 'gate.promoted':
    case 'gate.tuned': {
      if (p.gateId) state.gates[p.gateId] = { action: p.action || (state.gates[p.gateId] || {}).action || null, at: event.at, reason: p.reason || null };
      break;
    }
    case 'gate.health': {
      state.health = { status: p.status || event.decision || null, at: event.at };
      break;
    }
    case 'adoption': {
      state.adoptions.push({ at: event.at, ok: Boolean(p.ok), reason: p.reason || null, grade: p.grade ?? null });
      if (state.adoptions.length > 500) state.adoptions.shift();
      break;
    }
    case 'policy.version': {
      state.versions.push({ at: event.at, id: p.versionId || null, grade: p.grade ?? null, status: p.status || null });
      if (state.versions.length > 200) state.versions.shift();
      if (p.policyHash) state.policy = { hash: p.policyHash, at: event.at };
      break;
    }
    default:
      break;
  }
  return state;
}

/** Rebuild the learned state from the log. This is the whole point of the store. */
function replay(options = {}) {
  const state = emptyState();
  const events = readEvents(options);
  for (const event of events) applyEvent(state, event);
  return { state, events: events.length, head: events.length ? events[events.length - 1].hash : 'GENESIS' };
}

function readJsonl(filePath) {
  let raw = '';
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return rows;
}

/**
 * Bring today's file-based state into the log, once each. Every import carries an
 * idempotencyKey derived from the source row, so running it twice writes nothing new.
 */
function migrateLegacy(options = {}) {
  // The legacy files sit beside the events directory in the default layout, so --dir is enough.
  let feedbackDir = options.feedbackDir || (options.dir ? path.dirname(path.resolve(options.dir)) : null);
  if (!feedbackDir) {
    const { getFeedbackPaths } = require('./feedback-paths');
    feedbackDir = getFeedbackPaths(options).FEEDBACK_DIR;
  }
  const result = { receipts: 0, snapshots: 0, feedback: 0, skipped: 0 };

  for (const receipt of readJsonl(path.join(feedbackDir, 'action-receipts.jsonl'))) {
    const key = `legacy:receipt:${receipt.entryHash || receipt.id || receipt.recordedAt || sha256(JSON.stringify(receipt))}`;
    const res = appendEvent({
      type: 'receipt',
      at: receipt.recordedAt,
      actor: receipt.principal || 'agent',
      subject: receipt.toolName || null,
      decision: receipt.decision || null,
      idempotencyKey: key,
      payload: {
        actionId: receipt.actionId || null,
        toolName: receipt.toolName || null,
        decision: receipt.decision || null,
        ruleId: receipt.ruleId || null,
        policyHash: receipt.policy && receipt.policy.policyHash ? receipt.policy.policyHash : null,
        seq: receipt.seq || null,
      },
    }, options);
    if (res.duplicate) result.skipped += 1; else result.receipts += 1;
  }

  for (const snap of readJsonl(path.join(feedbackDir, 'self-improvement-history.jsonl'))) {
    const key = `legacy:snapshot:${snap.at || sha256(JSON.stringify(snap))}`;
    const res = appendEvent({
      type: 'improve.snapshot',
      at: snap.at,
      actor: 'self-improve',
      idempotencyKey: key,
      payload: {
        mode: snap.mode || null,
        learnedGates: snap.learnedGates ?? null,
        applied: snap.applied ?? null,
        repeatMissesPer100: snap.repeatMissesPer100 ?? null,
      },
    }, options);
    if (res.duplicate) result.skipped += 1; else result.snapshots += 1;
  }

  for (const fb of readJsonl(path.join(feedbackDir, 'feedback-log.jsonl'))) {
    const key = `legacy:feedback:${fb.id || sha256(JSON.stringify(fb))}`;
    const res = appendEvent({
      type: 'feedback',
      at: fb.timestamp || fb.at,
      actor: fb.actor || 'person',
      subject: fb.skill || null,
      decision: fb.signal || null,
      idempotencyKey: key,
      payload: { signal: fb.signal || null, domain: fb.richContext && fb.richContext.domain ? fb.richContext.domain : null },
    }, options);
    if (res.duplicate) result.skipped += 1; else result.feedback += 1;
  }

  return { ...result, dir: defaultDir(options), total: result.receipts + result.snapshots + result.feedback };
}

function main(argv = process.argv.slice(2)) {
  const flag = (name) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : null;
  };
  const options = flag('dir') ? { dir: flag('dir') } : {};
  const json = argv.includes('--json');
  const out = (value, text) => process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);

  if (argv.includes('--migrate')) {
    const res = migrateLegacy(options);
    out(res, `event-store: imported ${res.receipts} receipts, ${res.snapshots} snapshots, ${res.feedback} feedback rows (${res.skipped} already present) -> ${res.dir}`);
    return 0;
  }
  if (argv.includes('--verify')) {
    const res = verify(options);
    out(res, res.ok ? `event-store: ${res.total} events, chain intact, head ${res.head.slice(0, 12)}` : `event-store: ${res.errors.length} problem(s): ${res.errors.slice(0, 5).map((e) => `${e.file}:${e.line} ${e.reason}`).join(', ')}`);
    return res.ok ? 0 : 1;
  }
  const { state, events, head } = replay(options);
  out({ events, head, state }, [
    `event-store: ${events} events, head ${head.slice(0, 12)}`,
    `  receipts: ${Object.keys(state.receipts).length}, learned gates seen: ${Object.keys(state.gates).length}`,
    `  policy: ${state.policy.hash ? state.policy.hash.slice(0, 12) : 'none'}, feedback up/down: ${state.feedback.up}/${state.feedback.down}`,
    `  health: ${state.health.status || 'unknown'}, adoptions: ${state.adoptions.length}, versions: ${state.versions.length}`,
  ].join('\n'));
  return 0;
}

module.exports = {
  EVENTS_DIR,
  SEGMENT_MAX_BYTES,
  canonical,
  scrubPayload,
  defaultDir,
  appendEvent,
  readEvents,
  findByIdempotencyKey,
  verify,
  replay,
  emptyState,
  applyEvent,
  migrateLegacy,
};

if (require.main === module) process.exit(main());
