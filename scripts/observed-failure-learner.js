#!/usr/bin/env node
'use strict';

/**
 * observed-failure-learner.js: learn from commands that keep failing, with no thumbs needed.
 *
 * A thumbs-down tells ThumbGate what a person disliked. This module covers the other half: the
 * agent runs a command, it fails, and the same attempt fails again in another session. Counting
 * is mechanical (no model in the hot path) and uses scripts/failure-signature.js, so a changed
 * path, number, hash or wrapper does not hide the repeat.
 *
 *   record(payload)    PostToolUse / PostToolUseFailure on Bash: count failures and successes
 *   evaluate(payload)  PreToolUse on Bash: remind first; a same-session retry after the reminder
 *                      gets a firmer warning
 *
 * Lifecycle of one pattern:
 *   watching   counting. 3 failures across 2 distinct sessions promote it to a gate.
 *   gate       reminds on the next attempt.
 *   healed     3 consecutive successes of the same attempt retire it (back to watching, count reset).
 *   taught     5 reminders with no failure after the gate retire it the same way.
 *   terminal   a pattern retired 3 times stops re-promoting.
 *   demoted    3 failures after the gate, or 3 explicit overrides, demote it. It never
 *              re-promotes by itself; a person can set status back to "gate" in the file.
 *   expired    60 days with no failure or reminder remove it.
 *
 * WIRING: noteForFailure() runs in bin/cli.js observe-tool-result (PostToolUse / PostToolUseFailure),
 * and evaluate(), the `# thumbgate:proceed` override, and the opt-in deny run in
 * scripts/hook-pre-tool-use.js (PreToolUse).
 *
 * Default is advice only, in line with the Dec 1 2026 cut (only catastrophic commands block).
 * THUMBGATE_OBSERVED_FAILURE_BLOCK=1 makes the same-session retry a deny. Generic signatures and
 * diagnostic commands (tests, lint, grep) are never gated. A call that carries the comment
 * `# thumbgate:proceed` is let through and counted as an override. Fails open, never throws.
 * THUMBGATE_OBSERVED_FAILURES=off turns it off.
 *
 * Store: ~/.thumbgate/observed-failures.json (THUMBGATE_OBSERVED_FAILURES_FILE overrides). The
 * signature has no harness in it, so Claude Code, Cursor, Codex and Gemini CLI share one store.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { signatureOf, similarKeys } = require('./failure-signature');
const { redactSecrets } = require('./secret-redaction');

const BASH_TOOLS = new Set(['Bash', 'Shell', 'bash']);
const DEFAULTS = Object.freeze({
  promoteFailures: 3,
  promoteSessions: 2,
  healSuccesses: 3,
  taughtReminders: 5,
  demoteRecurrences: 3,
  demoteOverrides: 3,
  ttlDays: 60,
  maxPatterns: 300,
  maxSessions: 12,
});
const DAY_MS = 24 * 60 * 60 * 1000;
const PROCEED_MARK = /#\s*thumbgate:proceed\b/;

function enabled(env = process.env) {
  return !['off', '0', 'false', 'no'].includes(String(env.THUMBGATE_OBSERVED_FAILURES || '').trim().toLowerCase());
}

function storePath(env = process.env) {
  if (env.THUMBGATE_OBSERVED_FAILURES_FILE) return env.THUMBGATE_OBSERVED_FAILURES_FILE;
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'observed-failures.json');
}

function readStore(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && data.patterns && typeof data.patterns === 'object') return data;
  } catch { /* missing or corrupt: start clean */ }
  return { version: 1, patterns: {} };
}

function writeStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function commandOf(payload = {}) {
  const input = payload.tool_input || payload.toolInput || {};
  return typeof input.command === 'string' ? input.command : '';
}

function failed(payload = {}) {
  const name = String(payload.hook_event_name || payload.hookEventName || '');
  if (name === 'PostToolUseFailure') return true;
  if (typeof payload.error === 'string' && payload.error.trim()) return true;
  const r = payload.tool_response;
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    if (r.interrupted === true) return null; // the person stopped it: neither a failure nor a success
    for (const k of ['exit_code', 'exitCode', 'returnCode', 'code']) {
      if (typeof r[k] === 'number') return r[k] !== 0;
    }
  }
  return false;
}

function lastErrorLine(payload = {}) {
  const r = payload.tool_response;
  const text = (typeof payload.error === 'string' && payload.error)
    || (r && typeof r === 'object' && (r.stderr || r.stdout))
    || (typeof r === 'string' ? r : '');
  const line = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(-1)[0] || '';
  return redactSecrets(line).slice(0, 160);
}

function sessionOf(payload = {}) {
  return String(payload.session_id || payload.sessionId || 'unknown');
}

/** The stored pattern a key belongs to: exact first, then a near-duplicate. */
function findPattern(store, key) {
  if (store.patterns[key]) return store.patterns[key];
  return Object.values(store.patterns).find((p) => similarKeys(p.key, key)) || null;
}

function sweep(store, now, cfg) {
  for (const [k, p] of Object.entries(store.patterns)) {
    if (now - Number(p.lastSeenAt || 0) > cfg.ttlDays * DAY_MS) delete store.patterns[k];
  }
  const keys = Object.keys(store.patterns);
  if (keys.length > cfg.maxPatterns) {
    keys.sort((a, b) => store.patterns[a].lastSeenAt - store.patterns[b].lastSeenAt)
      .slice(0, keys.length - cfg.maxPatterns).forEach((k) => delete store.patterns[k]);
  }
}

/** Retire a gate back to watching with a clean count. A pattern that retires 3 times stops re-promoting. */
function retire(p, reason) {
  p.retired = (p.retired || 0) + 1;
  p.lastRetiredReason = reason;
  if (reason === 'healed') p.healedCount = (p.healedCount || 0) + 1;
  if (reason === 'taught') p.taughtCount = (p.taughtCount || 0) + 1;
  p.status = p.retired >= 3 ? 'terminal' : 'watching';
  p.failures = 0;
  p.sessions = [];
  p.reminders = 0;
  p.remindedSessions = [];
  p.recurredAfterGate = 0;
  p.successStreak = 0;
}

/**
 * What one call attempted. A chain (a && b) fails at an unknown segment, so it is counted as the
 * whole chain, never as its last command, which the shell may not have reached.
 */
function attemptKey(sig) {
  return sig.keys.length > 1 ? sig.keys.join(' && ') : sig.primary;
}

function newPattern(key, now) {
  return {
    key, status: 'watching', failures: 0, sessions: [], firstSeenAt: now, lastSeenAt: now,
    reminders: 0, remindedSessions: [], recurredAfterGate: 0, overrides: 0, successStreak: 0, lastError: '',
  };
}

/** Count one finished Bash call. Returns the pattern touched, or null. */
function record(payload, options = {}) {
  const env = options.env || process.env;
  if (!enabled(env) || !BASH_TOOLS.has(payload.tool_name || payload.toolName || '')) return null;
  const outcome = failed(payload);
  if (outcome === null) return null;
  const sig = signatureOf(commandOf(payload));
  if (!sig.primary || sig.generic || sig.diagnostic) return null;
  const cfg = { ...DEFAULTS, ...(options.config || {}) };
  const now = options.now || Date.now();
  const file = storePath(env);
  const store = readStore(file);
  sweep(store, now, cfg);
  const key = attemptKey(sig);
  const existing = findPattern(store, key);

  if (!outcome) {
    if (!existing) return null;
    existing.lastSeenAt = now;
    existing.successStreak = (existing.successStreak || 0) + 1;
    if (existing.status === 'gate' && existing.successStreak >= cfg.healSuccesses) retire(existing, 'healed');
    writeStore(file, store);
    return existing;
  }

  const p = existing || newPattern(key, now);
  const sid = sessionOf(payload);
  p.failures += 1;
  p.lastSeenAt = now;
  p.successStreak = 0;
  p.lastError = lastErrorLine(payload) || p.lastError;
  if (!p.sessions.includes(sid)) p.sessions = [...p.sessions, sid].slice(-cfg.maxSessions);
  if (p.status === 'gate') {
    p.recurredAfterGate += 1;
    if (p.recurredAfterGate >= cfg.demoteRecurrences) p.status = 'demoted';
  } else if (p.status === 'watching' && p.failures >= cfg.promoteFailures && p.sessions.length >= cfg.promoteSessions) {
    p.status = 'gate';
    p.promotedAt = now;
    p.remindedSessions = [];
    p.recurredAfterGate = 0;
  }
  store.patterns[existing ? existing.key : p.key] = p;
  writeStore(file, store);
  return p;
}

function reminderText(p, repeat) {
  const sessions = p.sessions.length;
  const head = repeat
    ? `[ThumbGate] SAME FAILURE AGAIN: you were already reminded about this command in this session.`
    : '[ThumbGate] REMINDER: this command has failed before.';
  const err = p.lastError ? ` Last error: ${p.lastError}` : '';
  return `${head} "${p.key.slice(0, 100)}" failed ${p.failures} times across ${sessions} session${sessions === 1 ? '' : 's'}.${err}`
    + ' Change the approach before running it again.';
}

/** Decide what to say before a Bash call. { action: 'none' | 'remind' | 'repeat' | 'proceed', message, deny } */
function evaluate(payload, options = {}) {
  const none = { action: 'none', message: '', deny: false };
  try {
    const env = options.env || process.env;
    if (!enabled(env) || !BASH_TOOLS.has(payload.tool_name || payload.toolName || '')) return none;
    const command = commandOf(payload);
    const sig = signatureOf(command);
    if (!sig.primary || sig.generic || sig.diagnostic) return none;
    const cfg = { ...DEFAULTS, ...(options.config || {}) };
    const now = options.now || Date.now();
    const file = storePath(env);
    const store = readStore(file);
    const hit = findPattern(store, attemptKey(sig));
    const p = hit && hit.status === 'gate' ? hit : null;
    if (!p) return none;
    const sid = sessionOf(payload);
    p.lastSeenAt = now;

    if (PROCEED_MARK.test(command)) {
      p.overrides += 1;
      if (p.overrides >= cfg.demoteOverrides) p.status = 'demoted';
      writeStore(file, store);
      return { action: 'proceed', message: '', deny: false };
    }
    const repeat = p.remindedSessions.includes(sid);
    if (!repeat) p.remindedSessions = [...p.remindedSessions, sid].slice(-cfg.maxSessions);
    p.reminders += 1;
    const taught = p.reminders >= cfg.taughtReminders && p.recurredAfterGate === 0;
    const message = reminderText(p, repeat);
    if (taught) retire(p, 'taught');
    writeStore(file, store);
    const blockOn = String(env.THUMBGATE_OBSERVED_FAILURE_BLOCK || '') === '1';
    return { action: repeat ? 'repeat' : 'remind', message, deny: repeat && blockOn };
  } catch {
    return none; // fail open
  }
}

/**
 * PostToolUseFailure entry point: count the call and, when the failing attempt is a gate, return the
 * reminder text to put beside the error. Empty string otherwise. Never throws.
 */
function noteForFailure(payload, options = {}) {
  try {
    const p = record(payload, options);
    if (!p || p.status !== 'gate' || failed(payload) !== true) return '';
    const cfg = { ...DEFAULTS, ...(options.config || {}) };
    const sid = sessionOf(payload);
    const repeat = p.remindedSessions.includes(sid);
    const env = options.env || process.env;
    const file = storePath(env);
    const store = readStore(file);
    const live = findPattern(store, p.key);
    if (live) {
      if (!repeat) live.remindedSessions = [...live.remindedSessions, sid].slice(-cfg.maxSessions);
      live.reminders += 1;
      writeStore(file, store);
    }
    return reminderText(p, repeat);
  } catch {
    return '';
  }
}

/** Plain summary for a report or a test. */
function summarize(options = {}) {
  const store = readStore(storePath(options.env || process.env));
  const byStatus = {};
  let healed = 0;
  let taught = 0;
  for (const p of Object.values(store.patterns)) {
    byStatus[p.status] = (byStatus[p.status] || 0) + 1;
    healed += typeof p.healedCount === 'number' ? p.healedCount : (p.lastRetiredReason === 'healed' ? 1 : 0);
    taught += typeof p.taughtCount === 'number' ? p.taughtCount : (p.lastRetiredReason === 'taught' ? 1 : 0);
  }
  return { patterns: Object.keys(store.patterns).length, byStatus, healed, taught };
}

module.exports = { DEFAULTS, enabled, storePath, record, evaluate, noteForFailure, summarize, failed };
