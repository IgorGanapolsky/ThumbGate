'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const SESSION_FILE_NAME = 'agent-session.json';
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const TOUCH_INTERVAL_MS = 60 * 1000;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HEX32_RE = /^[a-f0-9]{32}$/i;

function sanitizeSessionId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_RE.test(trimmed)) return null;
  return trimmed.slice(0, 120);
}

function isUuidOrHex32(value) {
  return typeof value === 'string' && (UUID_RE.test(value) || HEX32_RE.test(value));
}

function resolveTtlMs(env = process.env) {
  const parsed = Number(env && env.THUMBGATE_SESSION_TTL_MS);
  if (Number.isFinite(parsed) && parsed >= 1000 && parsed <= 30 * 24 * 60 * 60 * 1000) {
    return parsed;
  }
  return DEFAULT_SESSION_TTL_MS;
}

function resolveStateDir({ stateDir, feedbackDir, env = process.env } = {}) {
  if (stateDir && typeof stateDir === 'string') return stateDir;
  if (env && env.THUMBGATE_STATE_DIR) return env.THUMBGATE_STATE_DIR;
  if (feedbackDir && typeof feedbackDir === 'string') return feedbackDir;
  if (env && env.THUMBGATE_FEEDBACK_DIR) return env.THUMBGATE_FEEDBACK_DIR;
  const home = (env && (env.HOME || env.USERPROFILE)) || os.homedir() || '.';
  return path.join(home, '.thumbgate');
}

function explicitHostSessionId({ sessionId, session_id, env = process.env } = {}) {
  const candidates = [
    sessionId,
    session_id,
    env && env.THUMBGATE_SESSION_ID,
    env && env.CLAUDE_CODE_SESSION_ID,
    env && env.CLAUDE_SESSION_ID,
    env && env.CODEX_SESSION_ID,
    env && env.CURSOR_TRACE_ID,
  ];
  for (const candidate of candidates) {
    const clean = sanitizeSessionId(candidate);
    if (clean) return clean;
  }
  return null;
}

function readSessionRecord(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (stat.size > 4096) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const id = sanitizeSessionId(parsed.sessionId);
    const updatedAt = Number(parsed.updatedAt);
    const createdAt = Number(parsed.createdAt);
    if (!id || !UUID_RE.test(id) || !Number.isFinite(updatedAt)) return null;
    return {
      sessionId: id,
      createdAt: Number.isFinite(createdAt) ? createdAt : updatedAt,
      updatedAt,
    };
  } catch {
    return null;
  }
}

function writeSessionRecord(filePath, record) {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    return false;
  }
}

function readPersistedSessionId(options = {}) {
  const env = options.env || process.env;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const stateDir = resolveStateDir(options);
  const filePath = path.join(stateDir, SESSION_FILE_NAME);
  const record = readSessionRecord(filePath);
  if (!record) return null;
  const ttlMs = resolveTtlMs(env);
  if (now() - record.updatedAt > ttlMs) return null;
  return record.sessionId;
}

function resolveSessionId(options = {}) {
  const env = options.env || process.env;
  const explicit = explicitHostSessionId({
    sessionId: options.sessionId,
    session_id: options.session_id,
    env,
  });
  if (explicit) return explicit;

  const now = typeof options.now === 'function' ? options.now : Date.now;
  const persist = options.persist !== false;
  const stateDir = resolveStateDir(options);
  const filePath = path.join(stateDir, SESSION_FILE_NAME);
  const ttlMs = resolveTtlMs(env);
  const currentMs = now();

  const existing = readSessionRecord(filePath);
  if (existing && currentMs - existing.updatedAt <= ttlMs) {
    if (persist && currentMs - existing.updatedAt >= TOUCH_INTERVAL_MS) {
      writeSessionRecord(filePath, {
        sessionId: existing.sessionId,
        createdAt: existing.createdAt,
        updatedAt: currentMs,
      });
    }
    return existing.sessionId;
  }

  const freshId = crypto.randomUUID
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');
  if (persist) {
    writeSessionRecord(filePath, {
      sessionId: freshId,
      createdAt: currentMs,
      updatedAt: currentMs,
    });
  }
  return freshId;
}

function resetSessionId(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const stateDir = resolveStateDir(options);
  const filePath = path.join(stateDir, SESSION_FILE_NAME);
  const currentMs = now();
  const freshId = crypto.randomUUID
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');
  writeSessionRecord(filePath, {
    sessionId: freshId,
    createdAt: currentMs,
    updatedAt: currentMs,
  });
  return freshId;
}

function deterministicUuid(raw) {
  const hex = crypto.createHash('sha256').update(`thumbgate:session:${raw}`).digest('hex');
  const v4Byte = ((parseInt(hex.slice(12, 14), 16) & 0x0f) | 0x40).toString(16).padStart(2, '0');
  const varByte = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${v4Byte}${hex.slice(14, 16)}-${varByte}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Returns a UUID-shaped opaque session identifier safe for CLI/PostHog telemetry.
 * Preserves valid UUID/32-hex IDs directly; hashes non-UUID host strings into a
 * deterministic UUID so external telemetry never receives raw host session names.
 */
function resolveTelemetrySessionId(options = {}) {
  const resolved = resolveSessionId(options);
  if (!resolved) return null;
  if (isUuidOrHex32(resolved)) return resolved.toLowerCase();
  return deterministicUuid(resolved);
}

/**
 * Privacy-safe 64-hex SHA-256 hash of a session identifier for external analytics joins
 * (e.g. PostHog cli_init <-> first_block) without exposing raw session strings.
 */
function hashSessionId(sessionId) {
  const clean = sanitizeSessionId(sessionId);
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean.toLowerCase()).digest('hex');
}

module.exports = {
  SESSION_FILE_NAME,
  DEFAULT_SESSION_TTL_MS,
  sanitizeSessionId,
  isUuidOrHex32,
  resolveStateDir,
  explicitHostSessionId,
  readPersistedSessionId,
  resolveSessionId,
  resolveTelemetrySessionId,
  resetSessionId,
  hashSessionId,
};
