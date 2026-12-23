'use strict';

// A session key for the per-session budgets (scripts/warn-budget.js, scripts/context-budget.js).
// Field report, 8 Dec 2026 (Claude Enterprise, 35/100): "the same reminders are injected before almost every tool call."
// Both budgets dedupe by session id and do nothing without one, so a host whose hook payload carries no session id
// (and the cloud and enterprise hosts that name it differently) got every warning and lesson again on every call.
// The id comes from the payload, then from the host's own env, and last from the folder: calls in the same folder
// with less than IDLE_MS between them are one session; a longer silence starts a new one.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const IDLE_MS = 30 * 60 * 1000;
const MAX_KEYS = 50;
const ENV_NAMES = ['CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'CURSOR_SESSION_ID', 'CURSOR_TRACE_ID', 'THUMBGATE_SESSION_ID'];

function statePath(env) {
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'cache', 'anon-session.json');
}

function readState(env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(env), 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.keys ? parsed : { keys: {} };
  } catch { return { keys: {} }; }
}

function writeState(state, env) {
  try {
    const file = statePath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  } catch { /* a lost write only shows a reminder again */ }
}

/**
 * @param {object} input hook payload
 * @param {{ env?: object, now?: number }} [options]
 * @returns {string} never empty: the payload's id, a host env id, or `anon-<folder hash>-<n>`
 */
function resolveSessionKey(input = {}, { env = process.env, now = Date.now() } = {}) {
  const given = input.session_id || input.sessionId || input.conversation_id || input.conversationId || (input.session && input.session.id);
  if (given) return String(given);
  for (const name of ENV_NAMES) if (env[name]) return String(env[name]);
  const folder = String(input.cwd || input.workspace || process.cwd());
  const hash = crypto.createHash('sha256').update(folder).digest('hex').slice(0, 10);
  const state = readState(env);
  const row = state.keys[hash] || { n: 0, lastAt: 0 };
  if (!row.lastAt || now - row.lastAt > IDLE_MS) row.n += 1;
  row.lastAt = now;
  state.keys[hash] = row;
  const keys = Object.entries(state.keys).sort((a, b) => b[1].lastAt - a[1].lastAt).slice(0, MAX_KEYS);
  writeState({ keys: Object.fromEntries(keys) }, env);
  return `anon-${hash}-${row.n}`;
}

module.exports = { resolveSessionKey, IDLE_MS };
