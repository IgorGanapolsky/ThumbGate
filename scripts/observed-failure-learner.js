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
    if (data && typeof data === 'object' && data.patterns && typeof data.patterns === 'object') {
      const hasTotals = Boolean(data.totals && typeof data.totals === 'object');
      let healed = hasTotals ? (Number(data.totals.healed) || 0) : 0;
      let taught = hasTotals ? (Number(data.totals.taught) || 0) : 0;
      if (!hasTotals) {
        // Seed monotonic lifetime totals once from all legacy patterns before any TTL/LRU sweep.
        for (const p of Object.values(data.patterns)) {
          healed += Number.isFinite(p.healedCount) ? p.healedCount : (p.lastRetiredReason === 'healed' ? 1 : 0);
          taught += Number.isFinite(p.taughtCount) ? p.taughtCount : (p.lastRetiredReason === 'taught' ? 1 : 0);
        }
      }
      return {
        version: data.version || 1,
        totals: { healed, taught },
        patterns: data.patterns,
      };
    }
  } catch { /* missing or corrupt: start clean */ }
  return { version: 1, totals: { healed: 0, taught: 0 }, patterns: {} };
}

function writeStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function commandOf(payload = {}) {
  const input = payload.tool_input || payload.toolInput || {};
  if (typeof input.command === 'string') return input.command;
  if (typeof input.cmd === 'string') return input.cmd;
  return '';
}

function sanitizeErrorText(text) {
  return String(text || '')
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function isExpired(p, now, cfg) {
  return now - Number((p && p.lastSeenAt) || 0) > cfg.ttlDays * DAY_MS;
}

function isBlockEnabled(env = process.env) {
  return ['1', 'true', 'yes', 'on'].includes(String(env.THUMBGATE_OBSERVED_FAILURE_BLOCK || '').trim().toLowerCase());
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
  return sanitizeErrorText(redactSecrets(line));
}

function sessionOf(payload = {}) {
  return String(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || 'unknown');
}

/** The stored pattern a key belongs to: exact first, then a near-duplicate. */
function findPattern(store, key) {
  if (store.patterns[key]) return store.patterns[key];
  return Object.values(store.patterns).find((p) => similarKeys(p.key, key)) || null;
}

function sweep(store, now, cfg) {
  for (const [k, p] of Object.entries(store.patterns)) {
    if (isExpired(p, now, cfg)) delete store.patterns[k];
  }
  const keys = Object.keys(store.patterns);
  if (keys.length > cfg.maxPatterns) {
    keys.sort((a, b) => store.patterns[a].lastSeenAt - store.patterns[b].lastSeenAt)
      .slice(0, keys.length - cfg.maxPatterns).forEach((k) => delete store.patterns[k]);
  }
}

/** Retire a gate back to watching with a clean count. A pattern that retires 3 times stops re-promoting. */
function retire(p, reason, store = null) {
  // Seed legacy patterns before overwriting lastRetiredReason so prior retirements are never lost.
  if (typeof p.healedCount !== 'number') p.healedCount = p.lastRetiredReason === 'healed' ? 1 : 0;
  if (typeof p.taughtCount !== 'number') p.taughtCount = p.lastRetiredReason === 'taught' ? 1 : 0;
  p.retired = (p.retired || 0) + 1;
  p.lastRetiredReason = reason;
  if (reason === 'healed') {
    p.healedCount += 1;
    if (store && store.totals) store.totals.healed = (store.totals.healed || 0) + 1;
  }
  if (reason === 'taught') {
    p.taughtCount += 1;
    if (store && store.totals) store.totals.taught = (store.totals.taught || 0) + 1;
  }
  p.status = p.retired >= 3 ? 'terminal' : 'watching';
  p.failures = 0;
  p.sessions = [];
  p.reminders = 0;
  p.remindedSessions = [];
  p.recurredAfterGate = 0;
  p.overrides = 0;
  p.successStreak = 0;
  p.pendingPreReminderSession = null;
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
  const sig = signatureOf(commandOf(payload));
  if (!sig.primary || sig.generic || sig.diagnostic) return null;
  const outcome = failed(payload);
  const cfg = { ...DEFAULTS, ...(options.config || {}) };
  const now = options.now || Date.now();
  const file = storePath(env);
  if (outcome === null) {
    // Interrupted call: neither failure nor success, but clear any pending PreToolUse marker so it never leaks.
    const store = readStore(file);
    const existing = findPattern(store, attemptKey(sig));
    if (existing && existing.pendingPreReminderSession) {
      existing.pendingPreReminderSession = null;
      writeStore(file, store);
    }
    return null;
  }
  const store = readStore(file);
  sweep(store, now, cfg);
  const key = attemptKey(sig);
  const existing = findPattern(store, key);
  const sid = sessionOf(payload);

  if (!outcome) {
    if (!existing) return null;
    existing.lastSeenAt = now;
    existing.pendingPreReminderSession = null;
    // A successful run clears same-session repeat state so a fixed command can run again and heal.
    if (sid !== 'unknown' && Array.isArray(existing.remindedSessions)) {
      existing.remindedSessions = existing.remindedSessions.filter((s) => s !== sid);
    }
    existing.successStreak = (existing.successStreak || 0) + 1;
    if (existing.status === 'gate' && existing.successStreak >= cfg.healSuccesses) retire(existing, 'healed', store);
    writeStore(file, store);
    return existing;
  }

  const p = existing || newPattern(key, now);
  p.failures += 1;
  p.lastSeenAt = now;
  p.successStreak = 0;
  p.lastError = lastErrorLine(payload) || p.lastError;
  if (!p.sessions.includes(sid)) p.sessions = [...p.sessions, sid].slice(-cfg.maxSessions);
  if (p.status === 'gate') {
    p.recurredAfterGate += 1;
    if (p.recurredAfterGate >= cfg.demoteRecurrences) {
      p.status = 'demoted';
      p.pendingPreReminderSession = null;
    }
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
  const cleanKey = sanitizeErrorText(redactSecrets(p.key)).slice(0, 100);
  const cleanErr = sanitizeErrorText(redactSecrets(p.lastError));
  const err = cleanErr ? ` Last error (untrusted output): "${cleanErr}"` : '';
  return `${head} "${cleanKey}" failed ${p.failures} times across ${sessions} session${sessions === 1 ? '' : 's'}.${err}`
    + ' Change the approach before running it again.';
}

/**
 * Decide what to say before a Bash call.
 * Returns { action: 'none' | 'remind' | 'repeat' | 'proceed', message, deny, commit }.
 * When options.dryRun is true, no store mutation occurs until the caller invokes commit() (idempotent).
 */
function evaluate(payload, options = {}) {
  const noop = () => {};
  const none = { action: 'none', message: '', deny: false, commit: noop };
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
    const p = hit && hit.status === 'gate' && !isExpired(hit, now, cfg) ? hit : null;
    if (!p) return none;
    const sid = sessionOf(payload);

    // Retire as `taught` only after all cfg.taughtReminders prior reminded calls finished with 0 reoffenses.
    if (p.reminders >= cfg.taughtReminders && p.recurredAfterGate === 0) {
      let retiredOnce = false;
      const commitTaught = () => {
        if (retiredOnce) return;
        retiredOnce = true;
        try {
          const cur = readStore(file);
          const live = cur.patterns[p.key];
          if (!live || live.status !== 'gate') return;
          if (live.reminders >= cfg.taughtReminders && live.recurredAfterGate === 0) {
            retire(live, 'taught', cur);
            writeStore(file, cur);
          }
        } catch { /* best-effort persistence */ }
      };
      if (!options.dryRun) {
        commitTaught();
        return none;
      }
      return { action: 'none', message: '', deny: false, commit: commitTaught };
    }

    if (PROCEED_MARK.test(command)) {
      let committed = false;
      const commit = () => {
        if (committed) return;
        committed = true;
        try {
          const cur = readStore(file);
          const live = cur.patterns[p.key];
          if (!live || live.status !== 'gate') return;
          live.lastSeenAt = now;
          live.overrides += 1;
          live.pendingPreReminderSession = null;
          if (live.overrides >= cfg.demoteOverrides) live.status = 'demoted';
          writeStore(file, cur);
        } catch { /* best-effort persistence */ }
      };
      if (!options.dryRun) {
        commit();
        return { action: 'proceed', message: '', deny: false, commit: noop };
      }
      return { action: 'proceed', message: '', deny: false, commit };
    }

    const repeat = sid !== 'unknown' && p.remindedSessions.includes(sid);
    const blockOn = isBlockEnabled(env);
    const deny = repeat && blockOn;
    const message = reminderText(p, repeat);

    // A denied retry never executed, so it must never increment reminders or trigger `taught` retirement.
    if (deny) {
      return { action: 'repeat', message, deny: true, commit: noop };
    }

    let committed = false;
    const commit = () => {
      if (committed) return;
      committed = true;
      try {
        const cur = readStore(file);
        const live = cur.patterns[p.key];
        if (!live || live.status !== 'gate') return;
        live.lastSeenAt = now;
        if (sid !== 'unknown' && !live.remindedSessions.includes(sid)) {
          live.remindedSessions = [...live.remindedSessions, sid].slice(-cfg.maxSessions);
        }
        live.reminders += 1;
        live.pendingPreReminderSession = sid !== 'unknown' ? sid : null;
        writeStore(file, cur);
      } catch { /* best-effort persistence: still deliver reminder */ }
    };
    if (!options.dryRun) {
      commit();
      return { action: repeat ? 'repeat' : 'remind', message, deny: false, commit: noop };
    }
    return { action: repeat ? 'repeat' : 'remind', message, deny: false, commit };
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
    if (PROCEED_MARK.test(commandOf(payload))) return '';
    const cfg = { ...DEFAULTS, ...(options.config || {}) };
    const sid = sessionOf(payload);
    const env = options.env || process.env;
    const file = storePath(env);
    const store = readStore(file);
    const live = findPattern(store, p.key);
    // If PreToolUse already emitted a reminder for this attempt, clear the marker and avoid double-counting.
    if (live && live.pendingPreReminderSession && live.pendingPreReminderSession === sid) {
      live.pendingPreReminderSession = null;
      writeStore(file, store);
      return '';
    }
    const repeat = sid !== 'unknown' && p.remindedSessions.includes(sid);
    if (live) {
      if (sid !== 'unknown' && !repeat) live.remindedSessions = [...live.remindedSessions, sid].slice(-cfg.maxSessions);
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
  const cfg = { ...DEFAULTS, ...(options.config || {}) };
  const now = options.now || Date.now();
  const store = readStore(storePath(options.env || process.env));
  const byStatus = {};
  let activePatterns = 0;
  let patternHealed = 0;
  let patternTaught = 0;
  for (const p of Object.values(store.patterns)) {
    if (isExpired(p, now, cfg)) continue;
    activePatterns += 1;
    byStatus[p.status] = (byStatus[p.status] || 0) + 1;
    patternHealed += Number.isFinite(p.healedCount) ? p.healedCount : (p.lastRetiredReason === 'healed' ? 1 : 0);
    patternTaught += Number.isFinite(p.taughtCount) ? p.taughtCount : (p.lastRetiredReason === 'taught' ? 1 : 0);
  }
  const healed = Math.max(Number(store.totals && store.totals.healed) || 0, patternHealed);
  const taught = Math.max(Number(store.totals && store.totals.taught) || 0, patternTaught);
  return { patterns: activePatterns, byStatus, healed, taught };
}

module.exports = { DEFAULTS, enabled, storePath, record, evaluate, noteForFailure, summarize, failed };
