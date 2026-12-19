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
// candidate passes, the check stays a warning, as before.
//
// Repeat rule (Igor, 2 Dec 2026: "turn repeated mistakes into real blocks"): when the person has thumbed down
// the same command key REPEAT_BLOCK_MIN (3) or more times, that count is the evidence, and the check blocks
// even before 30 days of transcripts can backtest it. It never overrides a measured false-block rate: a
// backtest that shows the pattern also matching 2%+ calls the person let through keeps it a warning (law 12:
// few false positives). A repeat-earned block is re-backtested on every later run and demoted the moment real
// history or an override shows it wrong; every demotion is appended to lesson-check-false-positives.jsonl.
// Prose-only thumbs-downs (no command) never become blocks here: there is nothing to match. The replay result also reports skill over the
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
  // A thumb about a send with no send found is advice only: its stored command (a read or a test) is not what it is about.
  if (down && down.outboundAnchor === 'none') return null;
  return sc.recordedCommand(down) || extractedCommand(down);
}

const FILE = 'lesson-checks.json';
const FALSE_POSITIVE_LOG = 'lesson-check-false-positives.jsonl';
const REPEAT_BLOCK_MIN = 3;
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
 * A thumbs-down on a tool call that is not a shell command (Write, Edit, an MCP tool) still names a clear
 * target when it recorded a file, path or URL: "tool:<name> <target>". Only the repeat rule can enable such
 * a check (transcripts are replayed for Bash calls only), and it matches that tool on that target alone.
 */
function toolTargetOf(down) {
  const la = down && down.lastAction && typeof down.lastAction === 'object' ? down.lastAction : null;
  const tool = la && typeof la.tool === 'string' ? la.tool.trim() : '';
  if (!tool || tool === 'Bash' || tool === 'unknown' || sc.recordedCommand(down)) return null;
  let input = la.toolInput && typeof la.toolInput === 'object' ? la.toolInput : null;
  if (!input && typeof la.input === 'string') { try { input = JSON.parse(la.input); } catch { input = null; } }
  const raw = la.file || (input && (input.file_path || input.path || input.url)) || '';
  const target = String(raw).trim();
  if (target.length < 4 || target.length > 400) return null;
  return {
    tool,
    target,
    key: `tool:${tool} ${target}`,
    pattern: `^${escapeRegex(tool)}\\s+${escapeRegex(target)}$`,
  };
}

/** The key a thumbs-down counts under: its command key, else its tool target, else null (prose only). */
/** A read never earns a block: a thumbs-down filed under `cat`, a GET or a read script would block a harmless call. */
const REPLY_DECISION_MISTAKE_RE = /\b(?:asked\s+(?:the\s+)?(?:user|person|me)\s+to|told\s+(?:the\s+)?(?:user|person|me)\s+to|asking\s+(?:the\s+)?(?:user|person|me)\s+to|manual\s+step|paste\s+(?:the\s+)?(?:image|screenshot|output|log|text)|bounced\s+back|menu\s+of\s+options|instead\s+of\s+(?:reading|doing|running|checking|fixing)\s+it)\b/i;
const READ_WRAPPER_CMD_RE = /^(?:sudo\s+)?(?:[\w./-]*\/)?(?:[\w-]+-read|read-[\w-]+)\b/i;

/**
 * True when the feedback describes a reply/decision mistake (e.g., asking the person to paste an image
 * or perform a manual step) and does not name the prior tool command — so an innocent preceding tool
 * call (such as `find` or `tcc-read`) is never keyed as the culprit.
 */
function isReplyDecisionMistake(down) {
  if (!down || typeof down !== 'object') return false;
  const prose = [down.whatWentWrong, down.whatToChange, down.context].filter((v) => typeof v === 'string').join(' ').trim();
  if (!prose || !REPLY_DECISION_MISTAKE_RE.test(prose)) return false;
  const cmd = sc.recordedCommand(down);
  if (!cmd) return true;
  const firstToken = String(cmd).trim().split(/\s+/)[0] || '';
  const bin = firstToken.split('/').pop().toLowerCase();
  if (bin && bin.length >= 3 && prose.toLowerCase().includes(bin)) return false;
  return true;
}

function isReadOnlyDown(down) {
  const command = commandOf(down);
  if (command) {
    if (READ_WRAPPER_CMD_RE.test(String(command).trim())) return true;
    try { return require('./read-only-calls').isReadOnlyCommand(command); } catch { return false; }
  }
  const la = down && down.lastAction && typeof down.lastAction === 'object' ? down.lastAction : null;
  if (!la || typeof la.tool !== 'string' || !la.tool || la.tool === 'unknown') return false;
  let input = la.toolInput && typeof la.toolInput === 'object' ? la.toolInput : null;
  if (!input && typeof la.input === 'string') { try { input = JSON.parse(la.input); } catch { input = null; } }
  try { return require('./send-gate').isReadOnlyCall(la.tool, input || {}); } catch { return false; }
}

function actionKeyOf(down) {
  // A thumbs-down about a send that found no outbound action counts nowhere.
  if (down && down.outboundAnchor === 'none') return null;
  // A reply/decision mistake (e.g., asking the person to do a manual step) or a read-only call
  // must never accumulate thumbs-downs toward blocking an innocent tool call.
  if (isReplyDecisionMistake(down) || isReadOnlyDown(down)) return null;
  const command = commandOf(down);
  const key = command ? sc.commandKey(command) : null;
  if (key) return key;
  const t = toolTargetOf(down);
  return t ? t.key : null;
}

/** How many of the person's thumbs-downs were on this key (distinct thumbs, any store). */
function repeatCount(key, downs) {
  const ids = new Set();
  const isTool = key.startsWith('tool:');
  for (const d of downs) {
    if (isTool) {
      if (actionKeyOf(d) === key) ids.add(String(d.id || d.at));
      continue;
    }
    const c = commandOf(d);
    if (c && sc.commandMatchesKey(c, key)) ids.add(String(d.id || d.at));
  }
  return ids.size;
}

/** The backtest measured enough history to say the pattern also hits calls the person let through. */
function measuredNoisy(result) {
  return Boolean(result && result.scanned >= MIN_SCANNED_CALLS && result.matches > 0 && result.falsePct >= MAX_FALSE_PCT);
}

// Severity-aware blocking (docs/designs/2026-12-02-severity-aware-blocking.md, SaferAI 2.2.4). The declared risk
// tolerance (config/risk-tolerance.json) says a critical mistake class needs a block at its first thumbs-down. A check
// whose own key (the exact family its pattern blocks) matches a critical command pattern therefore blocks at the
// first qualifying thumbs-down instead of the third. Qualifying: the command came from a direct field (not the
// lastAction fallback, not a Clairic extraction, and failedCommand only when the thumbs-down is not about a claim),
// its own key is this key, it is inside the tolerance window, and the key has 3+ words. A same-store sibling that was
// demoted, measured noisy, or logged as a false positive in the last 90 days stops it. Overrides do not demote a
// severity block (the blocked agent can produce them); a noisy backtest does. Ways out, owned by the person: an
// acceptance for `command:<key>`, or THUMBGATE_SEVERITY_BLOCK=0. Both release a live block on a full run.
const FALSE_POSITIVE_MEMORY_DAYS = 90;

function directCommand(down) {
  if (!down || typeof down !== 'object') return null;
  let raw = (down.toolInput && down.toolInput.command) || (down.tool_input && down.tool_input.command) || down.command || null;
  if (!raw && down.failedCommand) {
    let aboutAClaim = false;
    try { aboutAClaim = require('./claim-gate-rules').isClaimComplaint(down.context || down.whatWentWrong || down.promptText || ''); } catch { aboutAClaim = false; }
    if (!aboutAClaim) raw = down.failedCommand;
  }
  const text = typeof raw === 'string' ? raw.trim() : '';
  return text.length >= 4 ? text : null;
}

function severityPolicy(env = process.env) {
  if (env.THUMBGATE_SEVERITY_BLOCK === '0') return null;
  try { return require('./risk-register').loadTolerance({ env }); } catch { return null; }
}

/** { threshold, severity } for a check key. Only a critical key gets less than REPEAT_BLOCK_MIN. */
function blockThreshold(key, policy, now = Date.now(), warnings = []) {
  const base = { threshold: REPEAT_BLOCK_MIN, severity: 'moderate' };
  if (!policy || !key || key.startsWith('tool:') || key.split(' ').length < 3) return base;
  try {
    const rr = require('./risk-register');
    if (rr.activeAcceptance(`command:${key}`, policy, now, warnings)) return base;
    if (rr.commandSeverity(key, policy) !== 'critical') return base;
    const tol = Number(policy.tolerance && policy.tolerance.critical);
    return { threshold: Math.min(REPEAT_BLOCK_MIN, Math.max(1, Number.isFinite(tol) ? tol : REPEAT_BLOCK_MIN)), severity: 'critical' };
  } catch { return base; }
}

/** Block threshold for a key on this machine, for callers that have only a key. */
function blockThresholdFor(key, { env = process.env, now = Date.now() } = {}) {
  return blockThreshold(key, severityPolicy(env), now);
}

/** A same-store check on the same pattern that was demoted or measured noisy, or a recent false-positive row for it. */
function siblingEvidenceAgainst(data, check, falsePositives, now = Date.now()) {
  const since = now - FALSE_POSITIVE_MEMORY_DAYS * DAY;
  if (falsePositives.some((r) => r && r.pattern === check.pattern && (Date.parse(r.at || '') || 0) >= since)) return true;
  return data.checks.some((c) => c !== check && c.pattern === check.pattern && (c.demotedAt || measuredNoisy(c.backtest)));
}

/** Thumbs-downs since `since` whose own direct command has exactly this key. */
function qualifyingCount(key, downs, since) {
  const ids = new Set();
  for (const d of downs) {
    if (!(Number(d.at) >= since)) continue;
    const c = directCommand(d);
    if (c && sc.commandKey(c) === key) ids.add(String(d.id || d.at));
  }
  return ids.size;
}

function logFalsePositive(feedbackDir, row) {
  try {
    fs.mkdirSync(feedbackDir, { recursive: true });
    fs.appendFileSync(path.join(feedbackDir, FALSE_POSITIVE_LOG), `${JSON.stringify(row)}\n`);
  } catch { /* the log never stops a run */ }
}

function loadFalsePositives(feedbackDir) {
  try {
    return fs.readFileSync(path.join(feedbackDir, FALSE_POSITIVE_LOG), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

/**
 * One pass over every store: draft and backtest a check for each thumbs-down that has none, re-test
 * warn checks (history grows), demote enabled checks that real overrides proved wrong.
 */
function runLessonToCheck({ env = process.env, now = Date.now(), stores, apply = true, release = true, calls: givenCalls, audit: givenAudit } = {}) {
  const dirs = stores || sc.listStores({ env });
  const thumbs = sc.loadThumbs(dirs, { env });
  const downs = thumbs.filter((t) => t.sig === 'down');
  // A caller that must stay fast (capture, right after a thumbs-down) passes calls: [] and audit: []: no
  // backtest runs, so only the repeat rule can enable a check, and the next full run backtests it.
  const calls = Array.isArray(givenCalls) ? givenCalls : sc.loadTranscriptCommands({ env, since: now - 30 * DAY }).calls;
  const audit = Array.isArray(givenAudit) ? givenAudit : sc.loadAudit(dirs, now - 30 * DAY);
  const summary = { thumbsDown: downs.length, noCommand: 0, drafted: 0, revised: 0, enabled: 0, warn: 0, demoted: 0, repeatEnabled: 0, severityEnabled: 0, released: 0, warnings: [], changes: [] };
  const policy = severityPolicy(env);
  if (policy && Array.isArray(policy.warnings)) summary.warnings.push(...policy.warnings);
  const fpCache = new Map();
  const falsePositivesOf = (dir) => { if (!fpCache.has(dir)) fpCache.set(dir, loadFalsePositives(dir)); return fpCache.get(dir); };
  const demote = (dir, check, reason, extra = {}) => {
    check.status = 'warn';
    check.demotedAt = nowIso;
    check.reason = reason;
    // Every other check on the same pattern is demoted with it, so a sibling cannot take over the block.
    const data = byStore.get(dir);
    for (const sibling of (data ? data.checks : [])) {
      if (sibling === check || sibling.pattern !== check.pattern || sibling.demotedAt) continue;
      sibling.status = 'warn';
      sibling.demotedAt = nowIso;
      sibling.reason = `demoted with ${check.id}: ${reason}`;
      delete sibling.coveredBy;
    }
    summary.demoted += 1;
    summary.changes.push({ id: check.id, to: 'warn', reason });
    logFalsePositive(dir, { at: nowIso, id: check.id, key: check.key, pattern: check.pattern, promotedBy: check.promotedBy || 'backtest', reason, ...extra });
  };
  // One blocking check per pattern per store: three thumbs-downs on the same command are one block, not three.
  const coveredBy = (data, check) => data.checks.find((c) => c !== check && c.status === 'enabled' && c.pattern === check.pattern && !c.coveredBy);
  const byStore = new Map();
  const nowIso = new Date(now).toISOString();

  for (const down of downs) {
    const command = commandOf(down);
    const toolTarget = command ? null : toolTargetOf(down);
    const pattern = command ? draftPattern(command) : (toolTarget && toolTarget.pattern);
    if (!pattern) { summary.noCommand += 1; continue; }
    const dir = down.store;
    if (!byStore.has(dir)) byStore.set(dir, loadChecks(dir));
    const data = byStore.get(dir);
    const key = toolTarget ? toolTarget.key : sc.commandKey(command);
    const id = checkId(down.id, key);
    let check = data.checks.find((c) => c.id === id);
    if (!check) {
      const what = toolTarget ? `${toolTarget.tool} on ${toolTarget.target}` : `\`${key} …\``;
      check = { id, feedbackId: down.id, ...(toolTarget ? { toolNames: [toolTarget.tool] } : (sc.recordedCommand(down) ? {} : { commandSource: 'clairic' })), projectKey: down.projectKey || null, key, pattern, action: 'block', status: 'warn', createdAt: nowIso, source: 'lesson-to-check', message: `ThumbGate lesson: the person thumbed down ${what} on ${new Date(down.at).toISOString().slice(0, 10)}.` };
      data.checks.push(check);
      summary.drafted += 1;
    }
    const repeats = repeatCount(key, downs);
    check.repeats = repeats;
    const sev = (command && !toolTarget) ? blockThreshold(key, policy, now, summary.warnings) : { threshold: REPEAT_BLOCK_MIN, severity: 'moderate' };
    check.severity = sev.severity;
    check.threshold = sev.threshold;
    const since = now - (policy ? policy.windowDays : 30) * DAY;
    const qualifying = sev.threshold < REPEAT_BLOCK_MIN ? qualifyingCount(key, downs, since) : 0;
    const severityQualifies = () => sev.threshold < REPEAT_BLOCK_MIN && qualifying >= sev.threshold
      && !siblingEvidenceAgainst(data, check, falsePositivesOf(dir), now);
    if (check.status === 'enabled' && check.promotedBy === 'severity' && release && repeats >= REPEAT_BLOCK_MIN && !severityQualifies()) {
      // Held by the repeat rule now: it becomes an ordinary repeat block, so overrides count again (readiness round 2, Major 1).
      check.promotedBy = 'repeat';
      check.message = `ThumbGate: the person thumbed down \`${key} …\` ${repeats} times, so it is blocked now. Do it another way, or ask them first.`;
      summary.changes.push({ id, to: 'enabled', reason: `severity block now held by the repeat rule (${repeats} thumbs-downs)`, promotedBy: 'repeat' });
    }
    if (check.status === 'enabled' && check.promotedBy === 'severity' && release && repeats < REPEAT_BLOCK_MIN && !severityQualifies()) {
      // Released, not demoted: nothing showed it wrong (an acceptance, the switch, the window, or a sibling's evidence).
      const cause = !policy ? 'THUMBGATE_SEVERITY_BLOCK=0'
        : sev.threshold >= REPEAT_BLOCK_MIN ? 'not a critical key any more, or an acceptance covers it'
          : qualifying < sev.threshold ? `no qualifying thumbs-down in the last ${policy.windowDays} days`
            : 'a sibling check on the same pattern was demoted or proved noisy';
      check.status = 'warn';
      check.releasedAt = nowIso;
      delete check.promotedBy;
      check.reason = `severity block released: ${cause}`;
      check.message = `ThumbGate lesson: the person thumbed down \`${key} …\` (severity block released: ${cause}).`;
      summary.released += 1;
      summary.changes.push({ id, to: 'warn', reason: check.reason });
    }
    // A released check falls through to the not-enabled branch in the same run, so a backtest or the repeat rule that
    // earns the block on its own keeps it blocking without a gap (Codex review on #5613).
    if (check.status === 'enabled' && check.promotedBy === 'severity') {
      // Overrides are not counted here: the blocked agent can produce them. Measured history can still demote it.
      const result = check.toolNames ? null : backtest(check.pattern, { calls, downs });
      if (measuredNoisy(result)) {
        check.backtest = { ...result, at: nowIso };
        demote(dir, check, `severity block demoted: it would have blocked ${result.falseBlocks} of ${result.matches} matching calls the person let through (${result.falsePct}%)`, { examples: result.examples });
      }
    } else if (check.status === 'enabled') {
      const { fires, overridden } = overridesSince(check, audit);
      if (overridden > 0 && (overridden / Math.max(fires, 1)) * 100 >= MAX_FALSE_PCT) {
        demote(dir, check, `overridden ${overridden} of ${fires} blocks since it was enabled`, { fires, overridden });
      } else if (check.promotedBy === 'repeat') {
        // Earned by the count, not a backtest: test it now that there may be history, and demote if noisy.
        const result = check.toolNames ? null : backtest(check.pattern, { calls, downs });
        if (measuredNoisy(result)) {
          check.backtest = { ...result, at: nowIso };
          demote(dir, check, `repeat block demoted: it would have blocked ${result.falseBlocks} of ${result.matches} matching calls the person let through (${result.falsePct}%)`, { examples: result.examples });
        }
      }
    } else if (!check.demotedAt) {
      // Transcripts replay Bash calls only, so a tool-target check has no backtest; only the repeat rule enables it.
      let result = check.toolNames ? null : backtest(check.pattern, { calls, downs });
      let verdict = check.toolNames ? { status: 'warn', reason: 'no transcript backtest for this tool' } : decide(result);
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
      let promotedBy = 'backtest';
      // A fast run (no transcripts) has no new evidence: an earlier measured rejection still stands.
      const fresh = Boolean(result && result.scanned > 0);
      const evidence = fresh ? result : (check.backtest || result);
      if (verdict.status === 'warn' && repeats >= REPEAT_BLOCK_MIN && !measuredNoisy(evidence)) {
        verdict = { status: 'enabled', reason: `thumbed down ${repeats} times (${REPEAT_BLOCK_MIN}+ counted repeats); ${verdict.reason}` };
        promotedBy = 'repeat';
      } else if (verdict.status === 'warn' && !measuredNoisy(evidence) && severityQualifies()) {
        verdict = { status: 'enabled', reason: `critical mistake: ${qualifying} qualifying thumbs-down${qualifying === 1 ? '' : 's'} in ${policy.windowDays} days, at or over the declared tolerance of ${sev.threshold} (config/risk-tolerance.json); ${verdict.reason}` };
        promotedBy = 'severity';
      }
      if (fresh || !check.backtest) check.backtest = result ? { ...result, at: nowIso } : null;
      if (fresh || verdict.status === 'enabled' || !check.reason) check.reason = verdict.reason;
      const covering = verdict.status === 'enabled' ? coveredBy(data, check) : null;
      if (covering) {
        check.coveredBy = covering.id;
        check.reason = `same pattern already blocks as ${covering.id}`;
      } else if (verdict.status === 'enabled') {
        check.status = 'enabled';
        check.enabledAt = nowIso;
        check.promotedBy = promotedBy;
        delete check.coveredBy;
        if (check.releasedAt) {
          check.message = `ThumbGate lesson: the person thumbed down \`${key} …\`; a backtest of the last 30 days shows blocking it is safe.`;
          delete check.releasedAt;
        }
        if (promotedBy === 'severity') {
          const times = qualifying === 1 ? 'once' : qualifying === 2 ? 'twice' : `${qualifying} times`;
          check.message = `ThumbGate: \`${key} …\` is a critical mistake (config/risk-tolerance.json) and the person thumbed it down ${times} in the last ${policy.windowDays} days, so it is blocked now. Do it another way, or ask them first.`;
          delete check.releasedAt;
          summary.severityEnabled += 1;
        }
        if (promotedBy === 'repeat') {
          const what = check.toolNames ? `${check.toolNames[0]} on ${key.slice(key.indexOf(' ') + 1)}` : `\`${key} …\``;
          check.message = `ThumbGate: the person thumbed down ${what} ${repeats} times, so it is blocked now. Do it another way, or ask them first.`;
          summary.repeatEnabled += 1;
        }
        summary.changes.push({ id, to: 'enabled', reason: verdict.reason, promotedBy });
      }
    }
    summary[check.status === 'enabled' ? 'enabled' : 'warn'] += 1;
  }
  summary.warnings = [...new Set(summary.warnings)];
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
    if (c.coveredBy) continue; // the same pattern already has its own gate
    const base = {
      message: c.message || `ThumbGate lesson check ${c.id}`,
      severity: 'high',
      source: 'lesson-check',
      projectKey: c.projectKey || 'unassigned',
      feedbackId: c.feedbackId,
    };
    gates.push({ ...base, id: c.id, pattern: c.pattern, ...(Array.isArray(c.toolNames) ? { toolNames: c.toolNames } : {}), action: c.status === 'enabled' ? 'block' : 'warn', proven: c.status === 'enabled' });
    if (typeof c.warnPattern === 'string' && c.warnPattern !== c.pattern) {
      wide.push({ ...base, id: `${c.id}-wide`, pattern: c.warnPattern, action: 'warn', proven: false });
    }
  }
  // Companion warnings go last: gates-engine caps lesson gates on the free tier, and a companion must never
  // take the slot of another lesson's own check.
  return gates.concat(wide);
}

module.exports = {
  isReadOnlyDown,
  isReplyDecisionMistake,
  FILE, FALSE_POSITIVE_LOG, REPEAT_BLOCK_MIN, repeatCount, actionKeyOf, toolTargetOf, measuredNoisy, loadFalsePositives, MAX_FALSE_PCT, commandOf, MIN_SCANNED_CALLS, MAX_PATTERN_WORDS, draftPattern, revisionCandidates, checkId, backtest,
  decide, revise, loadChecks, saveChecks, overridesSince, runLessonToCheck, gatesFromChecks, directCommand, blockThreshold, blockThresholdFor,
  siblingEvidenceAgainst, qualifyingCount, FALSE_POSITIVE_MEMORY_DAYS,
};
