'use strict';

// Per-session dedupe for the static context ThumbGate hooks attach to every tool call
// (recent corrective actions, recurring failure patterns). The same text re-read on every
// call costs input tokens; inject each unique lesson or static block at most once per session.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_SEEN_HASHES = 500;
const DEFAULT_MAX_INJECTION_BYTES = 300;

function storeDir(options = {}) {
  return options.dir || process.env.THUMBGATE_CONTEXT_DEDUPE_DIR
    || path.join(os.tmpdir(), 'thumbgate-context-dedupe');
}

function safeSessionId(sessionId) {
  return String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hashes = Array.isArray(parsed.hashes)
      ? parsed.hashes
      : (parsed.hash ? [parsed.hash] : []);
    const warnedOverrides = Array.isArray(parsed.warnedOverrides) ? parsed.warnedOverrides : [];
    return { hash: parsed.hash || '', hashes, warnedOverrides };
  } catch {
    return { hash: '', hashes: [], warnedOverrides: [] };
  }
}

function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      hash: state.hash || '',
      hashes: state.hashes.slice(-MAX_SEEN_HASHES),
      warnedOverrides: state.warnedOverrides.slice(-200),
      at: Date.now(),
    }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // a failed write only means the next call injects again
  }
}

/**
 * @param {string} sessionId
 * @param {string|null} text static context for this call
 * @returns {string|null} text if it should be injected, null if already injected in this session.
 *   Without a session id nothing is deduped.
 */
function dedupeSessionContext(sessionId, text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const sid = safeSessionId(sessionId);
  if (!sid) return text;
  const file = path.join(storeDir(options), `${sid}.json`);
  const state = readState(file);
  const hash = hashText(text);
  if (state.hash === hash || state.hashes.includes(hash)) return null;
  state.hash = hash;
  state.hashes.push(hash);
  writeState(file, state);
  return text;
}

/**
 * Record an overridden-gate warning once per (session, gate).
 * Returns true on the first call so the warning prints once; returns false on subsequent calls
 * in the same session so "logged, not blocked" does not spam context (2026-12-19 Finding 4).
 */
function markOverrideWarned(sessionId, gateId, options = {}) {
  const sid = safeSessionId(sessionId);
  const gate = String(gateId || '').trim();
  if (!sid || !gate) return true;
  const file = path.join(storeDir(options), `${sid}.json`);
  const state = readState(file);
  if (state.warnedOverrides.includes(gate)) return false;
  state.warnedOverrides.push(gate);
  writeState(file, state);
  return true;
}

function truncateUtf8(line, budget) {
  if (budget < 3) return '';
  const chars = Array.from(String(line));
  let out = '';
  for (const ch of chars) {
    if (Buffer.byteLength(`${out}${ch}…`, 'utf8') > budget) break;
    out += ch;
  }
  return out ? `${out.trimEnd()}…` : '…';
}

/**
 * Enforce a per-call byte budget on injected lesson/context text, truncating cleanly at line boundaries.
 */
function enforceInjectionBudget(text, maxBytes = Number(process.env.THUMBGATE_MAX_INJECTION_BYTES) || DEFAULT_MAX_INJECTION_BYTES) {
  if (typeof text !== 'string' || !text) return text;
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_INJECTION_BYTES;
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  const lines = text.split('\n');
  const kept = [];
  let used = 0;
  const isHeaderLine = (l) => !/^\s/.test(l) && /:\s*$/.test(l);
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length ? 1 : 0);
    if (used + lineBytes > limit) {
      const remaining = limit - used - (kept.length ? 1 : 0);
      const isHeader = isHeaderLine(line);
      if (kept.length === 0 || (remaining >= 24 && !isHeader)) {
        const budget = kept.length === 0 ? limit : remaining;
        const truncated = truncateUtf8(line, budget);
        if (truncated) kept.push(truncated);
      } else if (kept.length === 1 && isHeaderLine(kept[0]) && !isHeader) {
        // Never emit a bare orphan header with no lesson content underneath.
        kept.length = 0;
        const truncated = truncateUtf8(line, limit);
        if (truncated) kept.push(truncated);
      } else {
        // Strip any trailing header or blank line left without a body line underneath.
        while (kept.length > 0 && (!kept[kept.length - 1].trim() || isHeaderLine(kept[kept.length - 1]))) kept.pop();
      }
      break;
    }
    kept.push(line);
    used += lineBytes;
  }
  return kept.join('\n');
}

function resetSessionContext(sessionId, options = {}) {
  const sid = safeSessionId(sessionId);
  if (!sid) return false;
  const file = path.join(storeDir(options), `${sid}.json`);
  try {
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function logInjection(entry, options = {}) {
  try {
    const dir = options.logDir || process.env.THUMBGATE_CONTEXT_DEDUPE_LOG_DIR || storeDir(options);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'injection-bytes.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // logging is best effort
  }
}

module.exports = {
  dedupeSessionContext,
  markOverrideWarned,
  enforceInjectionBudget,
  resetSessionContext,
  logInjection,
  hashText,
  DEFAULT_MAX_INJECTION_BYTES,
};
