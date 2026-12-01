'use strict';

// lesson-to-check — every thumbs-down becomes a check, and a check blocks only once its backtest earns it
// (Igor, 1 Dec 2026, bar 2 of the proof scorecard).
//
// For each of the person's thumbs-downs with a recorded command:
//   1. draft a pattern from the command's key (program + the words that name the mistake);
//   2. backtest it on the last 30 days of Bash calls from Claude Code transcripts: a match that is the
//      thumbed-down call itself (or one shortly before another thumbs-down on the same command) is a true
//      catch; every other match is a call the person let through, so blocking it would be a false block;
//   3. enable it as a BLOCKING check only when false blocks are under 2% of its matches over 50+ scanned
//      calls; otherwise it stays a warning and says why.
// An enabled check that gets overridden afterwards (thumbgate unblock, or the same call re-run and allowed)
// past the 2% line is demoted to a warning on the next run. Checks live in <feedbackDir>/lesson-checks.json,
// which gates-engine loads beside auto-promoted gates.
//
// Thumbs-downs about prose (a wrong claim, a bad reply) have no command to match; they are counted as
// "no command" and stay advice until a claim or reply check exists for them.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sc = require('./proof-scorecard');

const FILE = 'lesson-checks.json';
const MAX_FALSE_PCT = 2;
const MIN_SCANNED_CALLS = 50;
const INCIDENT_WINDOW_MS = 30 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Regex source matching the command key at the start of the command or of any chained command. */
function draftPattern(command) {
  const key = sc.commandKey(command);
  if (!key) return null;
  return `(?:^|[;&|]\\s*|\\bsudo\\s+)${key.split(' ').map(escapeRegex).join('\\s+')}(?=$|\\s|[;&|])`;
}

function checkId(feedbackId, key) {
  return `lesson-${crypto.createHash('sha256').update(`${feedbackId}:${key}`).digest('hex').slice(0, 10)}`;
}

/**
 * Backtest one pattern. `downs` are all of the person's thumbs-downs (with `at`), `calls` the Bash calls.
 * A match is a true catch when a thumbs-down whose recorded command the pattern also matches came within
 * 30 minutes after it.
 */
function backtest(pattern, { calls, downs }) {
  let regex;
  try { regex = new RegExp(pattern, 'i'); } catch { return null; }
  const badAt = downs
    .filter((d) => { const c = sc.recordedCommand(d); return c && regex.test(c); })
    .map((d) => d.at);
  let matches = 0;
  let caught = 0;
  const innocent = [];
  for (const call of calls) {
    if (!regex.test(call.command)) continue;
    matches += 1;
    if (badAt.some((at) => at >= call.at && at - call.at <= INCIDENT_WINDOW_MS)) caught += 1;
    else innocent.push({ at: new Date(call.at).toISOString(), command: call.command.slice(0, 160) });
  }
  const falseBlocks = innocent.length;
  return {
    scanned: calls.length,
    matches,
    caught,
    falseBlocks,
    falsePct: matches ? Math.round((falseBlocks / matches) * 1000) / 10 : 0,
    examples: innocent.slice(-3),
  };
}

function decide(result) {
  if (!result) return { status: 'warn', reason: 'pattern did not compile' };
  if (result.scanned < MIN_SCANNED_CALLS) return { status: 'warn', reason: `only ${result.scanned} calls in 30 days of transcripts; need ${MIN_SCANNED_CALLS} to backtest` };
  if (!result.matches) return { status: 'warn', reason: `no call in ${result.scanned} transcript calls matches this pattern, so it has no backtest evidence yet` };
  if (result.falsePct >= MAX_FALSE_PCT) return { status: 'warn', reason: `would have blocked ${result.falseBlocks} of ${result.matches} matching calls the person let through (${result.falsePct}%)` };
  return { status: 'enabled', reason: `backtest: ${result.falseBlocks} false blocks in ${result.matches} matching calls out of ${result.scanned} (${result.falsePct}%)` };
}

function loadChecks(feedbackDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(feedbackDir, FILE), 'utf8'));
    return { version: 1, checks: Array.isArray(data.checks) ? data.checks : [] };
  } catch {
    return { version: 1, checks: [] };
  }
}

function saveChecks(feedbackDir, data) {
  fs.mkdirSync(feedbackDir, { recursive: true });
  const file = path.join(feedbackDir, FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** Enabled checks that were overridden after they were enabled, from audit rows ({ at, decision, gateId, ... }). */
function overridesSince(check, audit) {
  const since = Date.parse(check.enabledAt || check.createdAt || '') || 0;
  let fires = 0;
  let overridden = 0;
  for (let i = 0; i < audit.length; i += 1) {
    const row = audit[i];
    if (row.at < since || row.gateId !== check.id || row.decision !== 'deny') continue;
    fires += 1;
    const cmd = row.toolInput && row.toolInput.command;
    for (let j = i + 1; j < audit.length && audit[j].at - row.at <= 60 * 60 * 1000; j += 1) {
      const later = audit[j];
      const gate = later.override && later.override.gateId ? later.override.gateId : later.gateId;
      if ((later.decision === 'override' && gate === check.id) || (cmd && ['allow', 'warn'].includes(later.decision) && later.toolInput && later.toolInput.command === cmd)) {
        overridden += 1;
        break;
      }
    }
  }
  return { fires, overridden };
}

/**
 * One pass over every store: draft and backtest a check for each thumbs-down that has none, re-test
 * warn checks (history grows), demote enabled checks that real overrides proved wrong.
 */
function runLessonToCheck({ env = process.env, now = Date.now(), stores, apply = true } = {}) {
  const dirs = stores || sc.listStores({ env });
  const thumbs = sc.loadThumbs(dirs);
  const downs = thumbs.filter((t) => t.sig === 'down');
  const { calls } = sc.loadTranscriptCommands({ env, since: now - 30 * DAY });
  const audit = sc.loadAudit(dirs, now - 30 * DAY);
  const summary = { thumbsDown: downs.length, noCommand: 0, drafted: 0, enabled: 0, warn: 0, demoted: 0, changes: [] };
  const byStore = new Map();
  const nowIso = new Date(now).toISOString();

  for (const down of downs) {
    const command = sc.recordedCommand(down);
    const pattern = command ? draftPattern(command) : null;
    if (!pattern) { summary.noCommand += 1; continue; }
    const dir = down.store;
    if (!byStore.has(dir)) byStore.set(dir, loadChecks(dir));
    const data = byStore.get(dir);
    const key = sc.commandKey(command);
    const id = checkId(down.id, key);
    let check = data.checks.find((c) => c.id === id);
    if (!check) {
      check = { id, feedbackId: down.id, projectKey: down.projectKey || null, key, pattern, action: 'block', status: 'warn', createdAt: nowIso, source: 'lesson-to-check', message: `ThumbGate lesson: the person thumbed down \`${key} …\` on ${new Date(down.at).toISOString().slice(0, 10)}.` };
      data.checks.push(check);
      summary.drafted += 1;
    }
    if (check.status === 'enabled') {
      const { fires, overridden } = overridesSince(check, audit);
      if (overridden > 0 && (overridden / Math.max(fires, 1)) * 100 >= MAX_FALSE_PCT) {
        check.status = 'warn';
        check.demotedAt = nowIso;
        check.reason = `overridden ${overridden} of ${fires} blocks since it was enabled`;
        summary.demoted += 1;
        summary.changes.push({ id, to: 'warn', reason: check.reason });
      }
    } else if (!check.demotedAt) {
      const result = backtest(check.pattern, { calls, downs });
      const verdict = decide(result);
      check.backtest = { ...result, at: nowIso };
      check.reason = verdict.reason;
      if (verdict.status === 'enabled') {
        check.status = 'enabled';
        check.enabledAt = nowIso;
        summary.changes.push({ id, to: 'enabled', reason: verdict.reason });
      }
    }
    summary[check.status === 'enabled' ? 'enabled' : 'warn'] += 1;
  }
  if (apply) for (const [dir, data] of byStore) saveChecks(dir, data);
  return summary;
}

/** Gates for gates-engine: enabled checks block (`proven: true`), the rest warn. */
function gatesFromChecks(feedbackDir) {
  return loadChecks(feedbackDir).checks
    .filter((c) => c && typeof c.pattern === 'string' && c.id)
    .map((c) => ({
      id: c.id,
      pattern: c.pattern,
      action: c.status === 'enabled' ? 'block' : 'warn',
      proven: c.status === 'enabled',
      message: c.message || `ThumbGate lesson check ${c.id}`,
      severity: 'high',
      source: 'lesson-check',
      projectKey: c.projectKey || 'unassigned',
      feedbackId: c.feedbackId,
    }));
}

module.exports = {
  FILE, MAX_FALSE_PCT, MIN_SCANNED_CALLS, draftPattern, checkId, backtest, decide, loadChecks, saveChecks,
  overridesSince, runLessonToCheck, gatesFromChecks,
};
