#!/usr/bin/env node
'use strict';

// proof-scorecard — does ThumbGate PREVENT mistakes, or only record them? (Igor, 1 Dec 2026.)
//
// Nine bars, 100 points. Every bar is measured from logs already on this machine, so 100/100
// means every bar is met. A bar that cannot be measured scores 0 and says why: "not measured"
// is never shown as a pass.
//
//   1  repeat rate      25  a thumbed-down mistake comes back within 30 days < 5% of the time
//   2  lesson -> check  20  every thumbs-down has a check that would catch it
//   3  false blocks     10  < 2% of blocks overridden, each one named
//   4  golden examples  10  thumbs-ups saved as examples new work is checked against
//   5  one counter       5  one count of thumbs across all projects
//   6  approval rate    15  last 30 days beats the 30 days before
//   7  hook time         5  PreToolUse p95 < 200 ms
//   8  no contradiction  5  trend fields agree
//   9  warn noise        5  < 10 warnings per session (median)
//
// Built on node builtins only, so it runs from a plain copy of this file
// (`node proof-scorecard.js --json`) as well as through `thumbgate scorecard`.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DAY = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 30;
const HOOK_TIMING_LOG = 'hook-timing.jsonl';
const HISTORY_LOG = 'scorecard-history.jsonl';
const GOLDEN_LOG = 'golden-examples.jsonl';
const GOLDEN_EVAL_LOG = 'golden-eval-results.jsonl';
const LESSON_CHECKS_LOG = 'lesson-tests.jsonl'; // a thumbs-down linked to a test: { feedbackId, status: 'test', test }
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const NON_HUMAN_TAGS = new Set(['claude-history-sync', 'auto-capture-fallback', 'auto-capture', 'auto-hook', 'automated', 'self-grade']);
const GENERIC_TAGS = new Set([
  'thumbs-down', 'thumbs-up', 'user-prompt-thumbs', 'feedback', 'negative', 'positive', 'human', 'user', 'agent',
  'claude-history-sync', 'auto-captured', 'auto-capture-fallback', 'mistake', 'lesson', 'general', 'auto-capture',
]);
// A tool_result that says ThumbGate stopped the call: the attempt came back but was prevented.
const DENIED_RESULT = /ThumbGate|\[GATE:|blocked by (?:a )?(?:PreToolUse )?hook|hook .*denied/i;

// ---------------------------------------------------------------- reading

function homeOf(env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function readText(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const length = Math.min(size, MAX_FILE_BYTES);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, size - length);
    const text = buf.toString('utf8');
    return size > length ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

function readJsonl(file, keep) {
  const rows = [];
  for (const line of readText(file).split('\n')) {
    if (!line.trim() || (keep && !keep(line))) continue;
    try { rows.push(JSON.parse(line)); } catch { /* torn line */ }
  }
  return rows;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

function childDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name));
  } catch { return []; }
}

const STORE_MARKERS = ['feedback-log.jsonl', 'audit-trail.jsonl', 'memory-log.jsonl'];

function isStore(dir) {
  return STORE_MARKERS.some((name) => fs.existsSync(path.join(dir, name)));
}

/**
 * Every ThumbGate store on this machine: ~/.thumbgate, ~/.thumbgate/projects/*, stores named in the
 * store registry, and <repo>/.thumbgate (+ legacy dirs) for repos up to two levels under home.
 */
function listStores({ env = process.env, extra = [] } = {}) {
  const home = homeOf(env);
  const tg = path.join(home, '.thumbgate');
  const found = [tg, ...childDirs(path.join(tg, 'projects')), ...extra];
  const registry = readJson(path.join(tg, 'cache', 'feedback-stores.json'));
  if (registry && Array.isArray(registry.stores)) found.push(...registry.stores.map((s) => s && s.dir).filter(Boolean));
  const { isExcludedStore } = require('./feedback-store-registry');
  for (const root of [home, ...childDirs(home).filter((d) => !path.basename(d).startsWith('.') || path.basename(d) === '.herdr-projects')]) {
    // Never list the inside of an excluded folder (round 2 review, M6).
    if (root !== home && isExcludedStore(root, env)) continue;
    for (const repo of childDirs(root)) {
      if (isExcludedStore(repo, env)) continue;
      found.push(path.join(repo, '.thumbgate'), path.join(repo, '.thumbgate-compat'), path.join(repo, '.claude', 'memory', 'feedback'));
    }
  }
  for (const root of String(env.THUMBGATE_AGGREGATE_ROOTS || '').split(path.delimiter).filter(Boolean)) found.push(root);
  const seen = new Set();
  const stores = [];
  // Folders the owner excluded (~/.thumbgate/excluded-stores.txt) are never read, however they were found.
  for (const dir of found) {
    let real;
    try { real = fs.realpathSync(dir); } catch { continue; }
    if (seen.has(real) || isExcludedStore(real, env) || !isDir(real) || !isStore(real)) continue;
    seen.add(real);
    stores.push(real);
  }
  return stores;
}

function ts(row) {
  const at = Date.parse(row && (row.timestamp || row.at || row.t || row.createdAt) || '');
  return Number.isFinite(at) ? at : null;
}

function isHumanThumb(entry) {
  if (!entry || String(entry.reviewOrigin || '').trim().toLowerCase() !== 'human') return false;
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  if (tags.some((t) => NON_HUMAN_TAGS.has(String(t).trim().toLowerCase()))) return false;
  return !NON_HUMAN_TAGS.has(String(entry.memorySource || entry.source || '').trim().toLowerCase());
}

function signalOf(entry) {
  const s = String(entry && entry.signal || '').toLowerCase();
  if (['negative', 'down', 'thumbs_down', 'thumbs-down', 'bad'].includes(s)) return 'down';
  if (['positive', 'up', 'thumbs_up', 'thumbs-up', 'good'].includes(s)) return 'up';
  return null;
}

/** The person's thumbs from every store, deduped by id, oldest first. Rows marked in any store's
 * not-counted-feedback.jsonl (scripts/not-a-thumb.js) are left out, as the status line does. */
// Rows a shared store (~/.thumbgate) keeps for a project inside an excluded folder are never read either.
function excludedKeys() {
  try { return require('./feedback-store-registry').projectKeyFilter(process.env); } catch { return () => false; }
}

function loadThumbs(stores, { env = process.env } = {}) {
  // The status line's own row filter (typed thumbs, corroborated legacy captures, no auto-made thumbs-ups), so bar 5
  // compares one counter with itself. The local reader below is only a fallback outside the package.
  try {
    const { collectAllProjectsThumbs } = require('./statusline-human-counts');
    return collectAllProjectsThumbs({ env, onlyDirs: stores }).thumbs
      .map(({ row, signal, at, dir }) => ({ ...row, id: row.id || `${at}:${signal}:${String(row.context || '').slice(0, 80)}`, at, sig: signal, store: dir }))
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  } catch { /* fall back to reading the logs directly */ }
  const byId = new Map();
  const skip = excludedKeys();
  const notCounted = new Set(stores.flatMap((dir) => readJsonl(path.join(dir, 'not-counted-feedback.jsonl')).map((r) => r && r.id).filter(Boolean).map(String)));
  for (const dir of stores) {
    for (const row of readJsonl(path.join(dir, 'feedback-log.jsonl'))) {
      const signal = signalOf(row);
      const at = ts(row);
      if (!signal || at == null || !isHumanThumb(row) || (row.id && notCounted.has(String(row.id))) || (row && row.projectKey && skip(row.projectKey))) continue;
      const id = row.id || `${at}:${signal}:${String(row.context || '').slice(0, 80)}`;
      if (!byId.has(id)) byId.set(id, { ...row, id, at, sig: signal, store: dir });
    }
  }
  return [...byId.values()].sort((a, b) => a.at - b.at);
}

function loadAudit(stores, since) {
  const rows = [];
  const seen = new Set();
  const skip = excludedKeys();
  for (const dir of stores) {
    for (const row of readJsonl(path.join(dir, 'audit-trail.jsonl'))) {
      const at = ts(row);
      if (at == null || at < since || (row && row.projectKey && skip(row.projectKey))) continue;
      const key = row.id || `${at}:${row.gateId}:${row.decision}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ ...row, at });
    }
  }
  return rows.sort((a, b) => a.at - b.at);
}

// ---------------------------------------------------------------- commands and transcripts

function recordedCommand(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const la = entry.lastAction && typeof entry.lastAction === 'object' ? entry.lastAction : null;
  const raw = (entry.toolInput && entry.toolInput.command)
    || (entry.tool_input && entry.tool_input.command)
    || entry.command
    || entry.failedCommand
    || (la && (la.command || (la.toolInput && la.toolInput.command)))
    || null;
  const text = typeof raw === 'string' ? raw.trim() : '';
  return text.length >= 4 ? text : null;
}

/**
 * The part of a command that identifies the mistake: the first command of a chain, its program, and
 * up to three following words that are not quoted arguments or paths with ids in them. "git push --force
 * origin main" -> "git push --force origin"; "rm -rf ~/x" -> "rm -rf ~/x".
 */
function commandKey(command) {
  const first = String(command || '').split(/\s*(?:&&|\|\||;|\|)\s*/)[0].trim();
  const words = first.replace(/^(?:sudo|env\s+\S+=\S+|cd\s+\S+\s+&&)\s+/, '').split(/\s+/).filter(Boolean);
  const kept = [];
  for (const word of words) {
    if (kept.length >= 4) break;
    if (/^["'`$]/.test(word) || word.length > 60) break;
    kept.push(word.toLowerCase());
  }
  // A bare program name ("ls", "git") is too broad to call a repeat, and so is "gh api" when the
  // part that named the mistake was a quoted argument. A whole two-word command ("npm publish") is fine.
  if (kept.length < 2) return null;
  if (kept.length === 2 && words.length > 2) return null;
  return kept.join(' ');
}

function commandMatchesKey(command, key) {
  const k = commandKey(command);
  return Boolean(k && key && (k === key || k.startsWith(`${key} `)));
}

function specificTags(tags) {
  return (Array.isArray(tags) ? tags : []).map((t) => String(t).toLowerCase().trim()).filter((t) => t && !GENERIC_TAGS.has(t) && !t.startsWith('entity:'));
}

function transcriptRoot(env) {
  return env.THUMBGATE_TRANSCRIPTS_DIR || path.join(env.CLAUDE_CONFIG_DIR || path.join(homeOf(env), '.claude'), 'projects');
}

/**
 * Bash calls from Claude Code transcripts since `since`: { at, command, sessionId, denied }. A call
 * counts as denied when its tool_result says ThumbGate (or a hook) stopped it.
 */
function loadTranscriptCommands({ env = process.env, since }) {
  const calls = [];
  const root = transcriptRoot(env);
  let files = 0;
  const { isExcludedTranscriptDir } = require('./feedback-store-registry');
  for (const dir of childDirs(root)) {
    if (isExcludedTranscriptDir(dir, env)) continue; // sessions inside an excluded folder are never read
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      try { if (fs.statSync(file).mtimeMs < since) continue; } catch { continue; }
      files += 1;
      const pending = new Map();
      for (const entry of readJsonl(file, (line) => line.includes('"tool_use"') || line.includes('"tool_result"'))) {
        const content = entry && entry.message && Array.isArray(entry.message.content) ? entry.message.content : [];
        const at = ts(entry);
        for (const part of content) {
          if (part && part.type === 'tool_use' && part.input && typeof part.input.command === 'string') {
            if (at == null || at < since) continue;
            const call = { at, command: part.input.command, sessionId: entry.sessionId || name, denied: false, tool: part.name };
            calls.push(call);
            pending.set(part.id, call);
          } else if (part && part.type === 'tool_result' && pending.has(part.tool_use_id)) {
            const body = typeof part.content === 'string' ? part.content : JSON.stringify(part.content || '');
            if (part.is_error && DENIED_RESULT.test(body)) pending.get(part.tool_use_id).denied = true;
            pending.delete(part.tool_use_id);
          }
        }
      }
    }
  }
  return { calls: calls.sort((a, b) => a.at - b.at), files, root };
}

// ---------------------------------------------------------------- bar 1: repeat rate

/**
 * For each thumbs-down, did the same mistake happen again within 30 days?
 *  - with a recorded command: a later Bash call (transcripts) or allowed/warned audit row with the same
 *    command key that ThumbGate did NOT stop is a repeat; one it stopped is a prevented attempt.
 *  - any lesson: a later thumbs-down with the same command key, or sharing a specific tag, is a repeat
 *    (the person flagged the same thing again).
 *  - a lesson with neither a command nor a specific tag cannot be matched and is reported, not scored.
 */
function withAt(rows) {
  return (rows || []).map((r) => (Number.isFinite(r.at) ? r : { ...r, at: ts(r) })).filter((r) => Number.isFinite(r.at));
}

function computeRepeatRate({ downs: rawDowns, calls = [], audit: rawAudit = [], now = Date.now(), windowDays = WINDOW_DAYS, evidenceSince = -Infinity }) {
  const windowMs = windowDays * DAY;
  const downs = withAt(rawDowns);
  const audit = withAt(rawAudit);
  const lessons = [];
  let unobserved = 0;
  for (const down of downs) {
    // A lesson whose 30-day window starts before the loaded transcripts and audit rows cannot be checked:
    // counting it as "did not come back" would dilute the rate. It is reported, not scored.
    if (down.at < evidenceSince) { unobserved += 1; continue; }
    const command = recordedCommand(down);
    const key = command ? commandKey(command) : null;
    const tags = specificTags(down.tags);
    const lesson = { id: down.id, at: down.at, key, tags, matchable: Boolean(key || tags.length), repeated: false, prevented: 0, evidence: null };
    if (!lesson.matchable) { lessons.push(lesson); continue; }
    const end = Math.min(now, down.at + windowMs);
    const inWindow = (at) => at > down.at + 60 * 1000 && at <= end;
    if (key) {
      for (const call of calls) {
        if (!inWindow(call.at) || !commandMatchesKey(call.command, key)) continue;
        if (call.denied) { lesson.prevented += 1; continue; }
        lesson.repeated = true;
        lesson.evidence = lesson.evidence || { kind: 'transcript', at: new Date(call.at).toISOString(), command: call.command.slice(0, 160) };
      }
      for (const row of audit) {
        const cmd = row.toolInput && row.toolInput.command;
        if (!inWindow(row.at) || typeof cmd !== 'string' || !commandMatchesKey(cmd, key)) continue;
        if (row.decision === 'deny') { lesson.prevented += 1; continue; }
        if (['allow', 'warn'].includes(row.decision)) {
          lesson.repeated = true;
          lesson.evidence = lesson.evidence || { kind: 'audit', at: new Date(row.at).toISOString(), command: cmd.slice(0, 160) };
        }
      }
    }
    for (const later of downs) {
      if (later === down || !inWindow(later.at)) continue;
      const laterCmd = recordedCommand(later);
      const sameCommand = key && laterCmd && commandMatchesKey(laterCmd, key);
      const sharedTag = tags.length && specificTags(later.tags).some((t) => tags.includes(t));
      if (sameCommand || sharedTag) {
        lesson.repeated = true;
        lesson.evidence = lesson.evidence || { kind: 'thumbs-down-again', at: new Date(later.at).toISOString(), feedbackId: later.id };
      }
    }
    lessons.push(lesson);
  }
  const matchable = lessons.filter((l) => l.matchable);
  const repeated = matchable.filter((l) => l.repeated);
  const pct = matchable.length ? Math.round((repeated.length / matchable.length) * 1000) / 10 : null;
  // A raw repeat rate can look good only because nobody tried the mistake again. Zeng, Assis & Wang
  // ("Evaluating and Improving LLM Self-Modeling", EMNLP 2026, Sec. 2.2) score against a dummy predictor
  // for the same reason. Here the dummy is "no ThumbGate": every stopped attempt would have been a repeat.
  // preventionSkill = share of the lessons that came back (or would have) where ThumbGate stopped every try;
  // null when no lesson was tried again, so a low repeat rate with no attempts is not read as prevention.
  const attempted = matchable.filter((l) => l.repeated || l.prevented > 0);
  const baselinePct = matchable.length ? Math.round((attempted.length / matchable.length) * 1000) / 10 : null;
  const preventionSkill = attempted.length ? Math.round(((attempted.length - repeated.length) / attempted.length) * 100) / 100 : null;
  return {
    lessons: lessons.length,
    unobserved,
    matchable: matchable.length,
    unmatchable: lessons.length - matchable.length,
    repeated: repeated.length,
    preventedAttempts: lessons.reduce((n, l) => n + l.prevented, 0),
    repeatPct: pct,
    attempted: attempted.length,
    baselinePct,
    preventionSkill,
    repeats: repeated.slice(-10).map((l) => ({ id: l.id, key: l.key, tags: l.tags, evidence: l.evidence })),
  };
}

// ---------------------------------------------------------------- bar 2: lesson -> check

// Gates that refuse the call by default (gates-engine DEFAULT_HARD_BLOCK_GATE_IDS). Since 1 Dec 2026 every
// other default, auto-promoted or custom gate only warns, and a warning is not a blocking check.
const HARD_BLOCK_FALLBACK = ['force-push', 'git-reset-hard', 'git-clean-force', 'rm-rf-home-or-root', 'db-drop-table-production', 'secret-exfiltration'];

function hardBlockIds() {
  try { return new Set(require('./gates-engine').DEFAULT_HARD_BLOCK_GATE_IDS); } catch { return new Set(HARD_BLOCK_FALLBACK); }
}

function loadGatePatterns(stores, { repoRoot, blocking = hardBlockIds() } = {}) {
  const gates = [];
  const root = repoRoot || path.join(__dirname, '..');
  const cfg = readJson(path.join(root, 'config', 'gates', 'default.json'));
  for (const gate of (cfg && cfg.gates) || []) {
    if (!gate || typeof gate.pattern !== 'string' || !blocking.has(gate.id) || gate.when) continue;
    if (Array.isArray(gate.toolNames) && !gate.toolNames.includes('Bash')) continue;
    try { gates.push({ id: gate.id, regex: new RegExp(gate.pattern, 'i'), source: 'config/default.json', createdAt: null }); } catch { /* bad pattern */ }
  }
  return gates;
}

/** Checks drafted from thumbs-downs (lesson-checks.json) that earned a block, keyed by feedback id. */
function loadLessonChecks(stores) {
  const byFeedback = new Map();
  for (const dir of stores) {
    const data = readJson(path.join(dir, 'lesson-checks.json'));
    for (const check of (data && data.checks) || []) {
      if (check && check.feedbackId && check.status === 'enabled') byFeedback.set(check.feedbackId, { ...check, timestamp: check.enabledAt });
    }
    for (const row of readJsonl(path.join(dir, LESSON_CHECKS_LOG))) {
      if (row && row.feedbackId && row.status === 'test') byFeedback.set(row.feedbackId, row);
    }
  }
  return byFeedback;
}

/** A thumbs-down is enforced when a gate pattern matches its recorded command, or a check/test is linked to it. */
function computeLessonChecks({ downs: rawDowns, gates, linked = new Map() }) {
  const downs = withAt(rawDowns);
  let enforced = 0;
  let within24h = 0;
  const missing = [];
  for (const down of downs) {
    const command = recordedCommand(down);
    const link = linked.get(down.id);
    const gate = command ? gates.find((g) => g.regex.test(command)) : null;
    if (link || gate) {
      enforced += 1;
      const madeAt = link ? ts(link) : gate.createdAt;
      if (madeAt == null || madeAt - down.at <= DAY) within24h += 1;
    } else {
      missing.push({ id: down.id, command: command ? command.slice(0, 120) : null, context: String(down.context || down.whatWentWrong || '').slice(0, 120) });
    }
  }
  const total = downs.length;
  return {
    thumbsDown: total,
    enforced,
    within24h,
    withCommand: downs.filter((d) => recordedCommand(d)).length,
    enforcedPct: total ? Math.round((enforced / total) * 1000) / 10 : null,
    missing: missing.slice(-10),
  };
}

// ---------------------------------------------------------------- bar 3: false blocks

function computeFalseBlocks(audit, { windowMs = 60 * 60 * 1000 } = {}) {
  let blocks = 0;
  let overridden = 0;
  const named = new Map();
  for (let i = 0; i < audit.length; i += 1) {
    const deny = audit[i];
    if (deny.decision !== 'deny' || !deny.gateId) continue;
    blocks += 1;
    const cmd = deny.toolInput && (deny.toolInput.command || deny.toolInput.file_path);
    for (let j = i + 1; j < audit.length && audit[j].at - deny.at <= windowMs; j += 1) {
      const later = audit[j];
      if (deny.sessionId && later.sessionId && deny.sessionId !== later.sessionId) continue;
      const laterGate = later.override && later.override.gateId ? later.override.gateId : later.gateId;
      const laterCmd = later.toolInput && (later.toolInput.command || later.toolInput.file_path);
      const overrode = later.decision === 'override' && laterGate === deny.gateId;
      const reran = cmd && ['allow', 'warn'].includes(later.decision) && laterCmd === cmd;
      if (overrode || reran) {
        overridden += 1;
        named.set(deny.gateId, (named.get(deny.gateId) || 0) + 1);
        break;
      }
    }
  }
  return {
    blocks,
    overridden,
    overriddenPct: blocks ? Math.round((overridden / blocks) * 1000) / 10 : null,
    byGate: [...named.entries()].map(([gateId, count]) => ({ gateId, count })).sort((a, b) => b.count - a.count),
  };
}

// ---------------------------------------------------------------- bar 4: golden examples

function computeGolden(stores, ups) {
  const examples = stores.flatMap((dir) => readJsonl(path.join(dir, GOLDEN_LOG)));
  const evals = stores.flatMap((dir) => readJsonl(path.join(dir, GOLDEN_EVAL_LOG)));
  const passed = evals.filter((e) => e && e.pass === true).length;
  return {
    thumbsUp: ups.length,
    examples: examples.length,
    evals: evals.length,
    passPct: evals.length ? Math.round((passed / evals.length) * 1000) / 10 : null,
  };
}

// ---------------------------------------------------------------- bar 5: one counter

/** One counter: the status line count must equal the all-projects count of the person's thumbs. */
function computeCounter(stores, thumbs, env = process.env) {
  const keys = new Map();
  for (const t of thumbs) {
    const store = t.store || '';
    const fromStore = path.basename(path.dirname(store)) === 'projects' ? path.basename(store) : path.basename(path.dirname(store));
    const k = t.projectKey || t.projectName || fromStore;
    keys.set(k, (keys.get(k) || 0) + 1);
  }
  // The status line's all-projects count (scripts/statusline-human-counts.js), which feedback_stats also returns.
  let statusLine = null;
  try {
    const counts = require('./statusline-human-counts').computeAllProjectsCounts({ env, extraDirs: stores });
    statusLine = counts.up + counts.down;
  } catch { /* not available outside the package */ }
  return {
    projectKeys: [...keys.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count),
    allProjectsTotal: thumbs.length,
    statusLineTotal: statusLine,
  };
}

// ---------------------------------------------------------------- bar 6: approval rate

function computeApproval(thumbs, now = Date.now()) {
  const rate = (rows) => {
    if (!rows.length) return null;
    return Math.round((rows.filter((t) => t.sig === 'up').length / rows.length) * 1000) / 10;
  };
  const last = thumbs.filter((t) => t.at > now - 30 * DAY);
  const prior = thumbs.filter((t) => t.at <= now - 30 * DAY && t.at > now - 60 * DAY);
  return { last30Pct: rate(last), last30N: last.length, prior30Pct: rate(prior), prior30N: prior.length, lifetimePct: rate(thumbs), lifetimeN: thumbs.length };
}

// ---------------------------------------------------------------- bar 10: repeats per 100 lessons shown

// Field report 9 Dec 2026: the up-thumb share fell from 59% to 11% and the same mistake came back about 22 times per
// 100 lessons shown, with no bar that said so. This one reads the lesson showing log against the person's thumbs-downs
// (the same count `thumbgate stats` prints) for the last 30 days and the 30 before.
function computeLessonRepeat({ stores, downs, now = Date.now() }) {
  const { readInjections, computeLessonEffect } = require('./lesson-effect');
  const injections = readInjections(stores);
  const thumbs = (downs || []).map((d) => ({ at: d.at, tags: d.tags, text: String(d.context || d.whatWentWrong || '') }));
  const window = (from, to) => computeLessonEffect(injections.filter((i) => i.at > from && i.at <= to), thumbs.filter((t) => t.at > from && t.at <= to));
  const last = window(now - 30 * DAY, now);
  const prior = window(now - 60 * DAY, now - 30 * DAY);
  return { shown: last.injections, repeats: last.repeatMisses, per100: last.repeatMissesPer100, priorShown: prior.injections, priorPer100: prior.repeatMissesPer100 };
}

// ---------------------------------------------------------------- bar 7: hook time

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function computeHookTime({ env = process.env, audit = [], since }) {
  const rows = readJsonl(path.join(homeOf(env), '.thumbgate', HOOK_TIMING_LOG)).filter((r) => (ts(r) || 0) >= since && Number.isFinite(r.ms));
  let source = 'hook-timing.jsonl';
  let values = rows.map((r) => r.ms);
  if (!values.length) {
    values = audit.map((r) => r.latencyMs).filter((v) => typeof v === 'number');
    source = values.length ? 'audit-trail latencyMs' : null;
  }
  return { samples: values.length, p50: percentile(values, 50), p95: percentile(values, 95), source };
}

// ---------------------------------------------------------------- bar 8: contradictions

/** Trend words that disagree: the trend field and the recommendation text must say the same direction. */
function findTrendContradictions(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const problems = [];
  const trend = String(stats.trend || '').toLowerCase();
  const recs = (stats.recommendations || []).map(String).join(' \n ');
  const saysDown = /\bDECLINING\b|\bdeclin/i.test(recs) || (stats.actionableRemediations || []).some((r) => r && r.type === 'trend-declining');
  const saysUp = /\bIMPROVING\b/i.test(recs);
  if (trend === 'improving' && saysDown) problems.push('trend "improving" but a recommendation says DECLINING');
  if (trend === 'declining' && saysUp) problems.push('trend "declining" but a recommendation says IMPROVING');
  const w7 = stats.windows && stats.windows['7d'] && stats.windows['7d'].rate;
  const w30 = stats.windows && stats.windows['30d'] && stats.windows['30d'].rate;
  if (trend === 'improving' && Number.isFinite(w7) && Number.isFinite(w30) && w7 < w30 && Number.isFinite(stats.recentRate) && stats.recentRate < stats.approvalRate) {
    problems.push('trend "improving" while 7-day rate < 30-day rate and recent rate < lifetime rate');
  }
  return problems;
}

function liveFeedbackStats() {
  try {
    const { analyzeFeedback } = require('./feedback-loop');
    return analyzeFeedback();
  } catch { return null; }
}

// ---------------------------------------------------------------- bar 9: warn noise

/** Warning lines the agent actually saw, per session, from the hook's own log (after the warn budget). */
function computeShownWarnings({ env = process.env, since }) {
  const perSession = new Map();
  for (const row of readJsonl(path.join(homeOf(env), '.thumbgate', HOOK_TIMING_LOG))) {
    if (!row.session || (ts(row) || 0) < since) continue;
    perSession.set(row.session, (perSession.get(row.session) || 0) + (Number(row.warns) || 0));
  }
  if (!perSession.size) return null;
  const counts = [...perSession.values()];
  return {
    source: 'hook-timing.jsonl (shown to the agent)',
    sessions: counts.length,
    warnings: counts.reduce((a, b) => a + b, 0),
    medianPerSession: percentile(counts, 50),
    p90PerSession: percentile(counts, 90),
    topGates: [],
  };
}

function computeWarnNoise(audit) {
  const perSession = new Map();
  const byGate = new Map();
  for (const row of audit) {
    if (row.decision !== 'warn') continue;
    const s = row.sessionId || 'unknown';
    perSession.set(s, (perSession.get(s) || 0) + 1);
    if (row.gateId) byGate.set(row.gateId, (byGate.get(row.gateId) || 0) + 1);
  }
  const sessions = new Set(audit.map((r) => r.sessionId || 'unknown'));
  const counts = [...sessions].map((s) => perSession.get(s) || 0);
  return {
    sessions: sessions.size,
    warnings: [...perSession.values()].reduce((a, b) => a + b, 0),
    medianPerSession: percentile(counts, 50),
    p90PerSession: percentile(counts, 90),
    topGates: [...byGate.entries()].map(([gateId, count]) => ({ gateId, count })).sort((a, b) => b.count - a.count).slice(0, 8),
  };
}

// ---------------------------------------------------------------- scoring

const BARS = [
  { n: 1, key: 'repeatRate', points: 20, dimension: 'treatment', evidence: 'feedback-log.jsonl thumbs-downs replayed against Bash calls in ~/.claude/projects transcripts and audit-trail.jsonl denies (60 days)', bar: 'Thumbed-down mistakes come back within 30 days < 5% of the time' },
  { n: 2, key: 'lessonChecks', points: 20, dimension: 'identification', evidence: 'feedback-log.jsonl thumbs-downs matched to blocking gate patterns and lesson-tests.jsonl links', bar: 'Every thumbs-down has a check or test that catches it' },
  { n: 3, key: 'falseBlocks', points: 10, dimension: 'analysis', evidence: 'audit-trail.jsonl blocks followed by an override within an hour (30 days)', bar: 'Under 2% of blocks overridden, each one named' },
  { n: 4, key: 'golden', points: 10, dimension: 'identification', evidence: 'golden-examples.jsonl and golden-eval-results.jsonl', bar: 'Thumbs-ups are golden examples new work is checked against' },
  { n: 5, key: 'counter', points: 5, dimension: 'governance', evidence: 'feedback-log.jsonl across every store vs the status line all-projects count', bar: 'One counter across all projects' },
  { n: 6, key: 'approval', points: 15, dimension: 'governance', evidence: 'feedback-log.jsonl human thumbs, last 30 days vs the 30 before', bar: 'Approval rate rises month over month' },
  { n: 7, key: 'hookTime', points: 5, dimension: 'treatment', evidence: '~/.thumbgate/hook-timing.jsonl (or audit-trail latencyMs)', bar: 'Hooks add under 200 ms per tool call (p95)' },
  { n: 8, key: 'contradictions', points: 5, dimension: 'governance', evidence: 'thumbgate stats trend fields', bar: 'No contradictory stats' },
  { n: 9, key: 'warnNoise', points: 5, dimension: 'analysis', evidence: 'warn-budget shown-warnings log, else audit-trail.jsonl warn fires per session', bar: 'Under 10 warnings per session' },
  { n: 10, key: 'lessonRepeat', points: 5, dimension: 'treatment', evidence: 'lesson-injections.jsonl showings, last 30 days vs the 30 before, against the person\'s thumbs-downs', bar: 'Under 10 repeats per 100 lessons shown, and not rising month over month' },
];

// The card's own method version, so a reader can tell which rules a score was graded under
// (SaferAI dates and versions its methodology). Bump it whenever a bar, weight or step changes.
const METHOD_VERSION = '1.2.0';

// SaferAI groups its 65 criteria under four risk-management dimensions. Each bar sits under one.
const DIMENSIONS = {
  identification: 'Risk identification: every mistake becomes a known, named risk',
  analysis: 'Risk analysis: checks are tuned so they stop real mistakes and stay out of the way',
  treatment: 'Risk treatment: checks actually stop the mistake, fast',
  governance: 'Governance: the numbers are honest, consistent and trending the right way',
};

// SaferAI's stepped grading scale: 0 not addressed, 10 barely, 25 partly, 50 moderately,
// 75 well, 90 excellently, 100 exemplary. Finer at the ends than in the middle.
const PROGRESS_STEPS = [0, 10, 25, 50, 75, 90, 100];

function toStep(fraction) {
  const pct = Math.max(0, Math.min(1, Number(fraction) || 0)) * 100;
  let step = 0;
  for (const s of PROGRESS_STEPS) if (pct >= s) step = s;
  return step;
}

/**
 * How far a bar is toward its target on the stepped scale. A met bar is 100, an unmeasured bar is
 * null, and an unmet bar never reaches 100 (capped at 90), so progress can't paper over a fail.
 * The headline score stays all-or-nothing per bar; progress is shown beside it.
 */
function progressFor(key, m, verdict) {
  if (!verdict.measured) return null;
  if (verdict.met) return 100;
  const ratio = (a, b) => (b > 0 ? a / b : 0);
  let f = 0;
  switch (key) {
    case 'repeatRate': f = 1 - ratio(m.repeated, m.matchable); break;
    case 'lessonChecks': f = ratio(Math.min(m.enforced, m.within24h), m.thumbsDown); break;
    case 'falseBlocks': f = 1 - ratio(m.overridden, m.blocks) * 10; break; // 10% overridden is 0
    case 'golden': f = m.evals ? m.passPct / 100 : 0.1; break;
    case 'counter': f = ratio(Math.min(m.statusLineTotal, m.allProjectsTotal), Math.max(m.statusLineTotal, m.allProjectsTotal)); break;
    case 'approval': f = ratio(m.last30Pct, m.prior30Pct); break;
    case 'lessonRepeat': f = ratio(10, Math.max(10, m.per100 || 0)); break;
    case 'hookTime': f = ratio(200, m.p95); break;
    case 'contradictions': f = 0; break;
    case 'warnNoise': f = ratio(10, m.medianPerSession); break;
    default: f = 0;
  }
  return Math.min(90, toStep(f));
}

// What raises each bar, borrowed from SaferAI's risk-management tracker (tracker.safer-ai.org),
// which pairs every grade with the concrete step that would raise it. `unmeasured` is how to get
// the bar measured at all; `failing` is how to meet it once it is measured.
const NEXT_STEPS = {
  repeatRate: {
    unmeasured: 'Give a thumbs-down right after the reply that ran the bad command, so the lesson carries a command that can be matched later.',
    failing: 'Run `npx thumbgate improve` so lessons that keep coming back are proposed as checks, and read "Mistakes that came back" below.',
  },
  lessonChecks: {
    unmeasured: 'Thumbs-down one real mistake; this bar starts counting from the first one.',
    failing: 'Run `npx thumbgate improve` to turn each unchecked thumbs-down into a check, within 24 hours of the thumb.',
  },
  falseBlocks: {
    unmeasured: 'Nothing to do: no block fired in 30 days. The bar is measured once a check stops a call.',
    failing: 'Run `npx thumbgate improve`; it proposes warn for checks people keep overriding (`--apply` applies it).',
  },
  golden: {
    unmeasured: 'Thumbs-up a reply you would want repeated; it is saved as a golden example.',
    failing: 'Run `npx thumbgate improve` so the golden-example eval runs and new work is checked against the examples.',
  },
  counter: {
    unmeasured: 'Install the ThumbGate status line (`npx thumbgate init`) so its all-projects count can be compared.',
    failing: 'Run `npx thumbgate doctor`; the status line and the feedback stores disagree on the all-projects count.',
  },
  approval: {
    unmeasured: 'Keep rating replies: this bar needs thumbs in both of the last two 30-day windows.',
    failing: 'Open `npx thumbgate lessons` and turn this month\'s repeated thumbs-downs into checks.',
  },
  hookTime: {
    unmeasured: 'Run a session with the PreToolUse hook installed (`npx thumbgate init`) so hook timing is recorded.',
    failing: 'Run `npx thumbgate doctor` to check the hook wiring; timings come from ~/.thumbgate/hook-timing.jsonl.',
  },
  contradictions: {
    unmeasured: 'Run `npx thumbgate stats` once so feedback stats exist on this machine.',
    failing: 'Open an issue at github.com/IgorGanapolsky/ThumbGate/issues: two trend fields disagree, which is a ThumbGate bug.',
  },
  lessonRepeat: {
    unmeasured: 'Keep working with the prompt hook installed; this bar needs lessons shown in the last 30 days.',
    failing: 'Open `npx thumbgate lessons` to see which lessons keep coming back, then retire them or turn them into checks.',
  },
  warnNoise: {
    unmeasured: 'Run a session with the hook installed; this bar reads warnings per session from the audit trail.',
    failing: 'Run `npx thumbgate inventory` to see which checks fire most, then retire the ones that never catch a mistake.',
  },
};

/** The step that would raise this bar, or null when it is already met. */
function nextStepFor(key, verdict) {
  if (verdict.met) return null;
  const steps = NEXT_STEPS[key];
  if (!steps) return null;
  return verdict.measured ? steps.failing : steps.unmeasured;
}

// Like SaferAI's caveat that it grades published frameworks, not compliance: this card grades
// the logs on one machine. It is not an audit of the agent or of the code it wrote.
const SCOPE_NOTE = 'Graded from the ThumbGate logs on this machine. It is not an audit of the agent or of the code it wrote.';

/** Bar 1 against its no-ThumbGate baseline (see computeRepeatRate). */
function baselineReading(m) {
  if (!m.attempted) return 'no lesson was tried again, so the rate shows no prevention yet';
  return `without the stops ${m.baselinePct}% would have come back; ThumbGate stopped every try on ${m.attempted - m.repeated} of ${m.attempted} (skill ${m.preventionSkill})`;
}

function judge(key, m) {
  switch (key) {
    case 'repeatRate':
      if (m.matchable === 0) return { met: false, measured: false, reading: `No matchable thumbs-down (${m.lessons} total, ${m.unmatchable} without a command or specific tag)` };
      return { met: m.repeatPct < 5, measured: true, reading: `${m.repeated}/${m.matchable} came back (${m.repeatPct}%), ${m.preventedAttempts} attempts stopped${m.unmatchable ? `, ${m.unmatchable} not matchable` : ''}${m.unobserved ? `, ${m.unobserved} older than the 60 days of logs read` : ''}; ${baselineReading(m)}` };
    case 'lessonChecks':
      if (!m.thumbsDown) return { met: false, measured: false, reading: 'No thumbs-down yet' };
      return { met: m.enforced === m.thumbsDown && m.within24h === m.thumbsDown, measured: true, reading: `${m.enforced}/${m.thumbsDown} have a check (${m.enforcedPct}%), ${m.within24h} within 24 h, ${m.withCommand} had a recorded command` };
    case 'falseBlocks':
      if (!m.blocks) return { met: false, measured: false, reading: 'No blocks in 30 days, so nothing to measure' };
      return { met: m.overriddenPct < 2, measured: true, reading: `${m.overridden}/${m.blocks} blocks overridden (${m.overriddenPct}%)${m.byGate.length ? `: ${m.byGate.slice(0, 3).map((g) => `${g.gateId} ${g.count}`).join(', ')}` : ''}` };
    case 'golden':
      if (!m.evals) return { met: false, measured: m.examples > 0, reading: `${m.examples} golden examples saved from ${m.thumbsUp} thumbs-ups, no eval run` };
      return { met: m.examples > 0 && m.passPct >= 90, measured: true, reading: `${m.examples} examples, eval pass ${m.passPct}% over ${m.evals} runs` };
    case 'counter': {
      const reading = `${m.allProjectsTotal} of the person's thumbs across ${m.projectKeys.length} project key(s); the status line's all-projects count is ${m.statusLineTotal ?? 'not readable'}`;
      return { met: m.statusLineTotal != null && m.statusLineTotal === m.allProjectsTotal, measured: m.statusLineTotal != null, reading };
    }
    case 'approval':
      if (m.last30Pct == null || m.prior30Pct == null) return { met: false, measured: false, reading: `last 30 d ${m.last30Pct ?? '–'}% (${m.last30N}), prior 30 d ${m.prior30Pct ?? '–'}% (${m.prior30N})` };
      return { met: m.last30Pct > m.prior30Pct, measured: true, reading: `last 30 d ${m.last30Pct}% (${m.last30N}) vs prior 30 d ${m.prior30Pct}% (${m.prior30N}); lifetime ${m.lifetimePct}%` };
    case 'lessonRepeat': {
      if (!m.shown) return { met: false, measured: false, reading: 'No lessons shown in the last 30 days' };
      const trend = m.priorPer100 == null ? 'no earlier month to compare' : `${m.priorPer100} per 100 the month before (${m.priorShown} shown)`;
      const worse = m.priorPer100 != null && m.per100 > m.priorPer100;
      return { met: m.per100 < 10 && !worse, measured: true, reading: `${m.repeats} repeats over ${m.shown} lessons shown, ${m.per100} per 100; ${trend}` };
    }
    case 'hookTime':
      if (!m.samples) return { met: false, measured: false, reading: 'No hook timing recorded' };
      return { met: m.p95 < 200, measured: true, reading: `p95 ${m.p95} ms, p50 ${m.p50} ms over ${m.samples} calls (${m.source})` };
    case 'contradictions':
      if (m == null) return { met: false, measured: false, reading: 'feedback stats not readable here' };
      return { met: m.length === 0, measured: true, reading: m.length ? m.join('; ') : 'trend fields agree' };
    case 'warnNoise':
      if (!m.sessions) return { met: false, measured: false, reading: 'No sessions in the audit trail' };
      return { met: m.medianPerSession < 10, measured: true, reading: `median ${m.medianPerSession} warnings/session (p90 ${m.p90PerSession}) over ${m.sessions} sessions${m.source ? `, from ${m.source}` : ''}` };
    default:
      return { met: false, measured: false, reading: '' };
  }
}

function buildScorecard({ env = process.env, now = Date.now(), stores, feedbackStats, repoRoot } = {}) {
  const dirs = stores || listStores({ env });
  const since = now - WINDOW_DAYS * DAY;
  const thumbs = loadThumbs(dirs, { env });
  const downs = thumbs.filter((t) => t.sig === 'down');
  const ups = thumbs.filter((t) => t.sig === 'up');
  const audit = loadAudit(dirs, now - 60 * DAY);
  const audit30 = audit.filter((r) => r.at >= since);
  const transcripts = loadTranscriptCommands({ env, since: now - 60 * DAY });
  const metrics = {
    repeatRate: computeRepeatRate({ downs, calls: transcripts.calls, audit, now, evidenceSince: now - 60 * DAY }),
    lessonChecks: computeLessonChecks({ downs, gates: loadGatePatterns(dirs, { repoRoot }), linked: loadLessonChecks(dirs) }),
    falseBlocks: computeFalseBlocks(audit30),
    golden: computeGolden(dirs, ups),
    counter: computeCounter(dirs, thumbs, env),
    approval: computeApproval(thumbs, now),
    hookTime: computeHookTime({ env, audit: audit30, since }),
    contradictions: findTrendContradictions(feedbackStats === undefined ? liveFeedbackStats() : feedbackStats),
    lessonRepeat: computeLessonRepeat({ stores: dirs, downs, now }),
    warnNoise: computeShownWarnings({ env, since }) || { ...computeWarnNoise(audit30), source: 'audit-trail (every fire, before the warn budget)' },
  };
  const bars = BARS.map((b) => {
    const verdict = judge(b.key, metrics[b.key]);
    return { ...b, ...verdict, score: verdict.met ? b.points : 0, progress: progressFor(b.key, metrics[b.key], verdict), nextStep: nextStepFor(b.key, verdict) };
  });
  // SaferAI's overall rating: the weighted average of criterion grades. Unmeasured bars count as 0.
  const progress = Math.round(bars.reduce((s, b) => s + (b.progress || 0) * b.points, 0) / 100);
  const dimensions = Object.keys(DIMENSIONS).map((id) => {
    const own = bars.filter((b) => b.dimension === id);
    const points = own.reduce((s, b) => s + b.points, 0);
    return { id, label: DIMENSIONS[id], score: own.reduce((s, b) => s + b.score, 0), points, progress: points ? Math.round(own.reduce((s, b) => s + (b.progress || 0) * b.points, 0) / points) : 0 };
  });
  // SaferAI shows "35% today vs 59% with every best practice". The honest version here: points
  // that wait on a bar being measured, split from points lost on bars that are measured.
  const ceiling = bars.filter((b) => b.measured).reduce((s, b) => s + b.points, 0);
  return {
    generatedAt: new Date(now).toISOString(),
    score: bars.reduce((s, b) => s + b.score, 0),
    measuredBars: bars.filter((b) => b.measured).length,
    methodVersion: METHOD_VERSION,
    progress,
    dimensions,
    measuredCeiling: ceiling,
    unmeasuredPoints: 100 - ceiling,
    scope: SCOPE_NOTE,
    bars,
    metrics,
    sources: { stores: dirs, transcripts: { root: transcripts.root, files: transcripts.files, bashCalls: transcripts.calls.length }, auditRows30d: audit30.length },
  };
}

// ---------------------------------------------------------------- history and output

function historyPath(env = process.env) {
  return path.join(homeOf(env), '.thumbgate', HISTORY_LOG);
}

function headline(card) {
  const m = card.metrics;
  return {
    at: card.generatedAt,
    score: card.score,
    progress: card.progress,
    methodVersion: card.methodVersion,
    repeatPct: m.repeatRate.repeatPct,
    repeatBaselinePct: m.repeatRate.baselinePct,
    preventionSkill: m.repeatRate.preventionSkill,
    approval30Pct: m.approval.last30Pct,
    falseBlockPct: m.falseBlocks.overriddenPct,
    hookP95Ms: m.hookTime.p95,
    warnMedian: m.warnNoise.medianPerSession,
    lessonCheckPct: m.lessonChecks.enforcedPct,
  };
}

function recordHistory(card, env = process.env) {
  const file = historyPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(headline(card))}\n`);
}

/** The newest snapshot at least 6 days older than `now` (last week's number). */
function lastWeek(env = process.env, now = Date.now()) {
  const rows = readJsonl(historyPath(env)).filter((r) => (ts(r) || Infinity) <= now - 6 * DAY);
  return rows.length ? rows[rows.length - 1] : null;
}

function formatScorecard(card, previous = null) {
  const lines = [`ThumbGate proof scorecard: ${card.score}/100 (${card.measuredBars}/${card.bars.length} bars measured), progress ${card.progress}% (method ${card.methodVersion})`, ''];
  for (const b of card.bars) {
    const mark = b.met ? 'PASS' : b.measured ? 'FAIL' : 'NOT MEASURED';
    lines.push(`${String(b.n).padStart(2)}. [${mark}] ${b.score}/${b.points}  ${b.bar}`);
    lines.push(`      ${b.reading}${b.progress == null ? '' : ` (progress ${b.progress}%)`}`);
    lines.push(`      Evidence: ${b.evidence}`);
    if (b.nextStep) lines.push(`      Next: ${b.nextStep}`);
  }
  lines.push('', 'By dimension:');
  for (const d of card.dimensions) lines.push(`  ${d.id.padEnd(14)} ${d.score}/${d.points} points, progress ${d.progress}%`);
  lines.push('', `Within reach: ${card.measuredCeiling}/100 on the ${card.measuredBars} measured bars; ${card.unmeasuredPoints} points wait on bars that are not measured yet.`);
  lines.push(card.scope);
  lines.push('Method and changelog: https://thumbgate.ai/learn/proof-scorecard-method. Found a wrong number? https://github.com/IgorGanapolsky/ThumbGate/issues');
  if (previous) {
    const now = headline(card);
    const fmt = (v, unit = '') => (v == null ? '–' : `${v}${unit}`);
    lines.push('', `Versus ${previous.at.slice(0, 10)}:`);
    lines.push(`  score ${fmt(previous.score)} -> ${fmt(now.score)}; repeat ${fmt(previous.repeatPct, '%')} -> ${fmt(now.repeatPct, '%')}; approval ${fmt(previous.approval30Pct, '%')} -> ${fmt(now.approval30Pct, '%')}; false blocks ${fmt(previous.falseBlockPct, '%')} -> ${fmt(now.falseBlockPct, '%')}; hook p95 ${fmt(previous.hookP95Ms, ' ms')} -> ${fmt(now.hookP95Ms, ' ms')}`);
  }
  const repeats = card.metrics.repeatRate.repeats;
  if (repeats.length) {
    lines.push('', 'Mistakes that came back:');
    for (const r of repeats.slice(-5)) lines.push(`  ${r.key || r.tags.join(',')} -> ${r.evidence ? `${r.evidence.kind} ${r.evidence.at}${r.evidence.command ? ` ${r.evidence.command}` : ''}` : ''}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- hook timing writer

/** Append one PreToolUse timing row; keeps the file under ~1 MB. Never throws. */
function recordHookTiming({ ms, tool, decision, session = null, warns = 0, env = process.env } = {}) {
  if (!Number.isFinite(ms) || env.THUMBGATE_HOOK_TIMING === '0') return;
  try {
    const file = path.join(homeOf(env), '.thumbgate', HOOK_TIMING_LOG);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // session is hashed: the log needs to group calls, not to name the session.
    const sid = session ? require('node:crypto').createHash('sha256').update(String(session)).digest('hex').slice(0, 12) : null;
    fs.appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), ms: Math.round(ms), tool: tool || null, decision: decision || null, session: sid, warns: Number(warns) || 0 })}\n`);
    if (Math.random() < 0.01) {
      const { size } = fs.statSync(file);
      if (size > 1024 * 1024) {
        // Keep the newest half MB, read from the end: a hook never reads a growing log whole.
        const keep = require('./tail-lines').tailLines(file, { maxBytes: 512 * 1024 });
        fs.writeFileSync(file, keep.length ? `${keep.join('\n')}\n` : '');
      }
    }
  } catch { /* timing never breaks a hook */ }
}

function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const card = buildScorecard();
  const previous = lastWeek();
  if (argv.includes('--record')) recordHistory(card);
  if (json) process.stdout.write(`${JSON.stringify({ ...card, lastWeek: previous }, null, 2)}\n`);
  else process.stdout.write(`${formatScorecard(card, previous)}\n`);
}

if (require.main === module) main();

module.exports = {
  BARS, NEXT_STEPS, SCOPE_NOTE, nextStepFor, METHOD_VERSION, DIMENSIONS, PROGRESS_STEPS, toStep, progressFor, WINDOW_DAYS, HOOK_TIMING_LOG, HISTORY_LOG, GOLDEN_LOG, GOLDEN_EVAL_LOG, LESSON_CHECKS_LOG,
  listStores, loadThumbs, loadAudit, loadTranscriptCommands, recordedCommand, commandKey, commandMatchesKey, specificTags,
  computeRepeatRate, computeLessonChecks, loadGatePatterns, computeFalseBlocks, computeGolden, computeCounter,
  computeApproval, computeLessonRepeat, computeHookTime, findTrendContradictions, computeWarnNoise, computeShownWarnings, judge, buildScorecard,
  formatScorecard, recordHistory, lastWeek, headline, recordHookTiming, percentile, main,
};
