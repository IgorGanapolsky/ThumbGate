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
//
// Generate-verify-revise (after Zeng, Assis & Wang, "Evaluating and Improving LLM Self-Modeling", EMNLP 2026,
// Sec. 3.1, https://aclanthology.org/2026.emnlp-main.522.pdf): their pipeline proposes an edit, verifies it
// against the model's observed behavior, and feeds a failed edit back for revision instead of trusting the
// proposal. Here the drafted pattern is the proposal and the 30-day replay is the behavioral ground truth.
// When the draft fails only because it also matches calls the person let through, it is revised: narrowed
// one word at a time with the next words of the thumbed-down command, and each candidate is re-verified on
// the same replay. The first (broadest) candidate that still catches the thumbed-down call and stays under
// 2% false blocks becomes the blocking pattern; the original draft keeps warning on the wider family. If no
// candidate passes, the check stays a warning, as before. The replay result also reports skill over the
// paper's "dummy predictor" (here: no check at all), (caught - falseBlocks) / caught, so a pass is read
// against what doing nothing would have scored.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sc = require('./proof-scorecard');
const { extractedCommand } = require('./clairic-lesson-extract');

/**
 * The command a thumbs-down is about: the one it recorded, else the one Cloudflare Clairic read out of its
 * prose (scripts/clairic-lesson-extract.js, cached, opt-in). An extracted command goes through the same
 * backtest, so it can only block once 30 days of real calls back it.
 */
function commandOf(down) {
  return sc.recordedCommand(down) || extractedCommand(down);
}

const FILE = 'lesson-checks.json';
const MAX_FALSE_PCT = 2;
const MIN_SCANNED_CALLS = 50;
const INCIDENT_WINDOW_MS = 30 * 60 * 1000;
const MAX_PATTERN_WORDS = 8;
const DAY = 24 * 60 * 60 * 1000;

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patternFromWords(words) {
  return `(?:^|[;&|]\\s*|\\bsudo\\s+)${words.map(escapeRegex).join('\\s+')}(?=$|\\s|[;&|])`;
}

/** Regex source matching the command key at the start of the command or of any chained command. */
function draftPattern(command) {
  const key = sc.commandKey(command);
  if (!key) return null;
  return patternFromWords(key.split(' '));
}

/**
 * Narrower revisions of the drafted pattern, broadest first: the command key plus each next word of the
 * thumbed-down command (first command of a chain), stopping where commandKey stops (a quoted argument, a
 * variable, a very long word) and at MAX_PATTERN_WORDS.
 */
function revisionCandidates(command) {
  const key = sc.commandKey(command);
  if (!key) return [];
  const keyWords = key.split(' ');
  const first = String(command).split(/\s*(?:&&|\|\||;|\|)\s*/)[0].trim();
  const words = first.replace(/^(?:sudo|env\s+\S+=\S+)\s+/, '').split(/\s+/).filter(Boolean).map((w) => w.toLowerCase());
  if (words.slice(0, keyWords.length).join(' ') !== key) return [];
  const out = [];
  for (let n = keyWords.length + 1; n <= Math.min(words.length, MAX_PATTERN_WORDS); n += 1) {
    const word = words[n - 1];
    if (/^["'`$]/.test(word) || word.length > 60) break;
    out.push(patternFromWords(words.slice(0, n)));
  }
  return out;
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
    .filter((d) => { const c = commandOf(d); return c && regex.test(c); })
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
    // Skill over the no-check baseline (EMNLP 2026 self-modeling paper, Sec. 2.2): with no check every call
    // is allowed; blocking gains the caught calls and loses the false blocks, per bad call seen. 1 is
    // perfect, 0 is no better than no check, negative is worse. null when no bad call was seen.
    skill: caught ? Math.round(((caught - falseBlocks) / caught) * 100) / 100 : null,
    examples: innocent.slice(-3),
  };
}

/**
 * Generate-verify-revise: when the draft fails only on false blocks, try narrower candidates on the same
 * replay and return the first that the replay enables and that still catches the thumbed-down call.
 */
function revise(command, replay) {
  const tried = [];
  for (const pattern of revisionCandidates(command)) {
    const result = backtest(pattern, replay);
    tried.push(pattern);
    if (result && result.caught > 0 && decide(result).status === 'enabled') return { pattern, result, tried: tried.length };
  }
  return { pattern: null, result: null, tried: tried.length };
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
  const summary = { thumbsDown: downs.length, noCommand: 0, drafted: 0, revised: 0, enabled: 0, warn: 0, demoted: 0, changes: [] };
  const byStore = new Map();
  const nowIso = new Date(now).toISOString();

  for (const down of downs) {
    const command = commandOf(down);
    const pattern = command ? draftPattern(command) : null;
    if (!pattern) { summary.noCommand += 1; continue; }
    const dir = down.store;
    if (!byStore.has(dir)) byStore.set(dir, loadChecks(dir));
    const data = byStore.get(dir);
    const key = sc.commandKey(command);
    const id = checkId(down.id, key);
    let check = data.checks.find((c) => c.id === id);
    if (!check) {
      check = { id, feedbackId: down.id, ...(sc.recordedCommand(down) ? {} : { commandSource: 'clairic' }), projectKey: down.projectKey || null, key, pattern, action: 'block', status: 'warn', createdAt: nowIso, source: 'lesson-to-check', message: `ThumbGate lesson: the person thumbed down \`${key} …\` on ${new Date(down.at).toISOString().slice(0, 10)}.` };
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
      let result = backtest(check.pattern, { calls, downs });
      let verdict = decide(result);
      if (verdict.status === 'warn' && result && result.scanned >= MIN_SCANNED_CALLS && result.falsePct >= MAX_FALSE_PCT) {
        const draft = result;
        const revision = revise(command, { calls, downs });
        if (revision.pattern) {
          check.warnPattern = check.pattern;
          check.pattern = revision.pattern;
          check.revisedAt = nowIso;
          result = revision.result;
          verdict = decide(result);
          verdict.reason = `narrowed: the draft would have blocked ${draft.falseBlocks} of ${draft.matches} matching calls the person let through; ${verdict.reason}`;
          summary.revised += 1;
        }
      }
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

/**
 * Gates for gates-engine: enabled checks block (`proven: true`), the rest warn. A revised check also keeps
 * its original, wider draft as a warning (`<id>-wide`), so narrowing the block never drops the warning.
 */
function gatesFromChecks(feedbackDir) {
  const gates = [];
  const wide = [];
  for (const c of loadChecks(feedbackDir).checks) {
    if (!c || typeof c.pattern !== 'string' || !c.id) continue;
    const base = {
      message: c.message || `ThumbGate lesson check ${c.id}`,
      severity: 'high',
      source: 'lesson-check',
      projectKey: c.projectKey || 'unassigned',
      feedbackId: c.feedbackId,
    };
    gates.push({ ...base, id: c.id, pattern: c.pattern, action: c.status === 'enabled' ? 'block' : 'warn', proven: c.status === 'enabled' });
    if (typeof c.warnPattern === 'string' && c.warnPattern !== c.pattern) {
      wide.push({ ...base, id: `${c.id}-wide`, pattern: c.warnPattern, action: 'warn', proven: false });
    }
  }
  // Companion warnings go last: gates-engine caps lesson gates on the free tier, and a companion must never
  // take the slot of another lesson's own check.
  return gates.concat(wide);
}

module.exports = {
  FILE, MAX_FALSE_PCT, commandOf, MIN_SCANNED_CALLS, MAX_PATTERN_WORDS, draftPattern, revisionCandidates, checkId, backtest,
  decide, revise, loadChecks, saveChecks, overridesSince, runLessonToCheck, gatesFromChecks,
};
