#!/usr/bin/env node
'use strict';

// risk-register — a risk tolerance declared in advance, and a report of every mistake class that crossed it
// without a blocking check (Igor, 2 Dec 2026: "take their ideas, improve our system", about SaferAI's
// Frontier Risk Management Tracker, https://tracker.safer-ai.org/).
//
// Borrowed from SaferAI's criteria:
//   1.1.2  exclusions documented   -> thumbs-downs that fit no class are counted and listed, not dropped
//   1.3.2.3 severe and probable first -> classes are ordered by severity x likelihood
//   2.1    risk tolerance set in advance -> config/risk-tolerance.json, per severity
//   2.2    KRI paired with KCI      -> KRI = thumbs-downs in the class in the window;
//                                      KCI = every thumbs-down in the class is covered by a BLOCKING control
//                                      (enabled lesson check, or a default hard-block gate on its command)
//   2.2.4  pre-commitment to pause  -> --strict exits 2 while any class is over tolerance; the only ways
//                                      out are a blocking control or a written, owned, expiring risk acceptance
//
// A mistake class is the set of the person's thumbs-downs that share a command key (proof-scorecard
// commandKey, on the command lesson-to-check would use) or a specific tag. A thumbs-down can sit in several
// classes. Control is judged per thumbs-down, not per class: a thumbs-down is covered only when an ENABLED
// lesson check is linked to it, or its command matches an enabled check or a default hard-block gate. Lessons,
// warnings and linked tests are not controls (a test runs in CI; it never refuses a call). This is a report:
// it changes no gate. Design: docs/designs/2026-12-02-risk-tolerance-register.md.
//
// Usage: thumbgate risk-register [--json] [--strict] [--days N]

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sc = require('./proof-scorecard');

const DAY = 24 * 60 * 60 * 1000;
const SEVERITIES = ['critical', 'high', 'moderate'];
const WEIGHT = { critical: 3, high: 2, moderate: 1 };
const DEFAULT_TOLERANCE = { critical: 1, high: 2, moderate: 3 };
const BROAD_SHARE = 0.2; // a tag on more than this share of thumbs-downs identifies nothing
const BROAD_MIN_DOWNS = 10;
const MAX_PATTERN_CHARS = 200;
const MAX_MATCH_CHARS = 500; // commands are cut before matching, so a slow user pattern stays bounded
const USER_FILE = 'risk-tolerance.json';
const MAX_ACCEPT_DAYS = 90; // an acceptance must expire; one set further ahead is ignored with a warning
// A quantified group followed by another quantifier ((a+)+, (a|b*)*, (x+){2,}) can backtrack for ever. This is a
// heuristic, not a proof: it misses some shapes (((a+))+, (a|a)*b). Commands are also cut to MAX_MATCH_CHARS.
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)[+*{]/;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function lowerList(list) {
  return (Array.isArray(list) ? list : []).map((t) => String(t).toLowerCase().trim()).filter(Boolean);
}

function compilePatterns(list, warnings, where) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const source = String(raw);
    if (!source || source.length > MAX_PATTERN_CHARS) { warnings.push(`${where}: pattern skipped (empty or over ${MAX_PATTERN_CHARS} chars)`); continue; }
    if (NESTED_QUANTIFIER.test(source)) { warnings.push(`${where}: pattern rejected, nested quantifier can hang: ${source}`); continue; }
    try { out.push({ source, regex: new RegExp(source, 'i') }); } catch (err) { warnings.push(`${where}: bad pattern ${source} (${err.message})`); }
  }
  return out;
}

/**
 * The repo's declared tolerance, tightened by the person's own file (~/.thumbgate/risk-tolerance.json):
 * tag and pattern lists are added together; each tolerance is the lower of the two, never below 1.
 */
function loadTolerance({ repoRoot = path.join(__dirname, '..'), userFile, env = process.env } = {}) {
  const warnings = [];
  const base = readJson(path.join(repoRoot, 'config', USER_FILE)) || {};
  const file = userFile || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', USER_FILE);
  const user = readJson(file);
  const tolerance = {};
  for (const s of SEVERITIES) {
    const repoValue = Number((base.tolerance || {})[s]) || DEFAULT_TOLERANCE[s];
    const userValue = Number(user && (user.tolerance || {})[s]);
    const chosen = Number.isFinite(userValue) && userValue > 0 ? Math.min(repoValue, userValue) : repoValue;
    tolerance[s] = Math.max(1, Math.floor(chosen));
  }
  const severity = {};
  for (const s of ['critical', 'high']) {
    const a = (base.severity || {})[s] || {};
    const b = (user && user.severity && user.severity[s]) || {};
    severity[s] = {
      tags: [...new Set([...lowerList(a.tags), ...lowerList(b.tags)])],
      patterns: [
        ...compilePatterns(a.commandPatterns, warnings, `config/${USER_FILE} ${s}`),
        ...compilePatterns(b.commandPatterns, warnings, `${file} ${s}`),
      ],
    };
  }
  const windowDays = Math.max(1, Number(base.windowDays) || sc.WINDOW_DAYS);
  const accepted = [
    ...acceptances(base.accepted, `config/${USER_FILE}`, warnings),
    ...acceptances(user && user.accepted, file, warnings),
  ];
  const hash = crypto.createHash('sha256').update(JSON.stringify({
    tolerance, windowDays, accepted,
    severity: Object.fromEntries(Object.entries(severity).map(([k, v]) => [k, { tags: v.tags, patterns: v.patterns.map((p) => p.source) }])),
  })).digest('hex').slice(0, 12);
  return { tolerance, severity, windowDays, accepted, hash, userFile: user ? file : null, warnings };
}

/** Risk acceptances: { class, reason, owner, expires }. All four are required; the date must parse. */
function acceptances(list, where, warnings) {
  const out = [];
  for (const a of Array.isArray(list) ? list : []) {
    const ok = a && typeof a.class === 'string' && a.class && a.reason && a.owner && Number.isFinite(Date.parse(a.expires || ''));
    if (!ok) { warnings.push(`${where}: risk acceptance skipped (needs class, reason, owner and an expires date)`); continue; }
    out.push({ class: a.class, reason: String(a.reason), owner: String(a.owner), expires: new Date(Date.parse(a.expires)).toISOString(), source: where });
  }
  return out;
}

/** The command lesson-to-check would match: the recorded one, else the one extracted from the feedback text. */
function commandFor(down) {
  try {
    const recorded = sc.recordedCommand(down);
    if (recorded) return { command: recorded, extracted: false };
    const other = require('./lesson-to-check').commandOf(down);
    return other ? { command: other, extracted: true } : null;
  } catch {
    const recorded = sc.recordedCommand(down);
    return recorded ? { command: recorded, extracted: false } : null;
  }
}

/** Agents prefix commands with `cd <dir> &&`. Keying on that would merge every command run in one folder. */
function stripCdPrefix(command) {
  return String(command || '').replace(/^\s*(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*)+/, '');
}

/** The first command of a chain after any leading cd steps: the part the class key and its severity describe. */
function headCommand(command) {
  return stripCdPrefix(command).split(/\s*(?:&&|\|\||;|\|)\s*/)[0].trim().slice(0, MAX_MATCH_CHARS);
}

// Tags that say where a thumbs-down came from, not what the mistake was. owner-relayed marks a correction the owner
// passed on through an agent (feedback-paths ownerCorrections routes); it counts as the owner's thumb, so it is rated
// like any other, by its mistake tags.
const PROVENANCE_TAGS = new Set(['owner-relayed', 'claude-ai-project', 'igor-rules']);

/** Tags as strings only; a single string tag counts as a one-element list. Provenance tags are not mistake classes. */
function tagsOf(down) {
  const raw = typeof down.tags === 'string' ? [down.tags] : Array.isArray(down.tags) ? down.tags : [];
  return sc.specificTags(raw.filter((t) => typeof t === 'string')).filter((t) => !PROVENANCE_TAGS.has(t));
}

function idOf(down) {
  return String(down.id || `${down.at}:${String(down.context || '').slice(0, 40)}`);
}

/** Classes by command key and specific tag. Tags carried by too many thumbs-downs are dropped as broad. */
// Tags named in the critical or high lists are never dropped: a frequent severe tag is the risk to surface.
function classify(downs, { broadShare = BROAD_SHARE, keepTags = [] } = {}) {
  const keep = new Set(keepTags);
  const tagCount = new Map();
  for (const d of downs) for (const t of new Set(tagsOf(d))) tagCount.set(t, (tagCount.get(t) || 0) + 1);
  const broadList = downs.length >= BROAD_MIN_DOWNS
    ? [...tagCount].filter(([t, n]) => n / downs.length > broadShare && !keep.has(t)).map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    : [];
  const broad = new Set(broadList.map((b) => b.tag));
  const classes = new Map();
  const unclassified = [];
  const seen = new Set();
  for (const d of downs) {
    const id = idOf(d);
    if (seen.has(id)) continue; // the same thumbs-down from two stores counts once
    seen.add(id);
    const keys = [];
    const found = commandFor(d);
    const key = found ? sc.commandKey(stripCdPrefix(found.command)) : null;
    if (key) keys.push(`command:${key}`);
    for (const t of new Set(tagsOf(d))) if (!broad.has(t)) keys.push(`tag:${t}`);
    if (!keys.length) { unclassified.push(d); continue; }
    for (const k of keys) {
      if (!classes.has(k)) classes.set(k, []);
      classes.get(k).push(d);
    }
  }
  return { classes, unclassified, broadTags: broadList };
}

// A command class is rated by its commands only, a tag class by its own tag only, so a 'secret' tag on one
// thumbs-down does not make that thumbs-down's harmless build command critical.
function severityOf(key, classDowns, policy) {
  if (key.startsWith('tag:')) {
    const tag = key.slice(4);
    if (policy.severity.critical.tags.includes(tag)) return 'critical';
    return policy.severity.high.tags.includes(tag) ? 'high' : 'moderate';
  }
  let best = 'moderate';
  for (const d of classDowns) {
    const found = commandFor(d);
    const level = found ? commandSeverity(found.command, policy) : 'moderate';
    if (level === 'critical') return 'critical';
    if (level === 'high') best = 'high';
  }
  return best;
}

/** Severity of one command (or a command key) from the declared patterns, judged on its head command. */
function commandSeverity(text, policy) {
  const command = headCommand(String(text || ''));
  if (!command || !policy || !policy.severity) return 'moderate';
  if (policy.severity.critical.patterns.some((p) => p.regex.test(command))) return 'critical';
  if (policy.severity.high.patterns.some((p) => p.regex.test(command))) return 'high';
  return 'moderate';
}

/** The unexpired acceptance for a class key, or null. More than MAX_ACCEPT_DAYS ahead is ignored with a warning. */
function activeAcceptance(classKey, policy, now = Date.now(), warnings = []) {
  return ((policy && policy.accepted) || []).find((a) => {
    if (a.class !== classKey || Date.parse(a.expires) <= now) return false;
    if (Date.parse(a.expires) - now > MAX_ACCEPT_DAYS * DAY) {
      warnings.push(`risk acceptance for ${classKey} ignored: it expires more than ${MAX_ACCEPT_DAYS} days ahead (${a.expires.slice(0, 10)})`);
      return false;
    }
    return true;
  }) || null;
}

/** Enabled lesson checks (lesson-checks.json, status 'enabled') and linked tests (lesson-tests.jsonl) from every store. */
function loadControls(stores) {
  const checks = [];
  const tested = new Set();
  for (const dir of stores) {
    let data = null;
    try { data = JSON.parse(fs.readFileSync(path.join(dir, 'lesson-checks.json'), 'utf8')); } catch { /* none */ }
    for (const c of (data && data.checks) || []) {
      if (!c || c.status !== 'enabled' || typeof c.pattern !== 'string') continue;
      let regex = null;
      try { regex = new RegExp(c.pattern, 'i'); } catch { /* unusable pattern: still a link by feedback id */ }
      checks.push({ id: c.id || null, feedbackId: c.feedbackId || null, projectKey: c.projectKey || null, regex });
    }
    let text = '';
    try { text = fs.readFileSync(path.join(dir, sc.LESSON_CHECKS_LOG), 'utf8'); } catch { /* none */ }
    for (const line of text.split('\n')) {
      try { const row = JSON.parse(line); if (row && row.status === 'test' && row.feedbackId) tested.add(String(row.feedbackId)); } catch { /* torn line */ }
    }
  }
  return { checks, tested };
}

// A lesson check blocks only in its own project (gates-engine scopes lesson gates; project-identity decides).
// A check with no recorded project applies everywhere, as enforcement does.
function checkApplies(check, down) {
  const pk = check.projectKey;
  const gate = { scope: 'project', projectKey: pk, legacyUnscoped: !pk || pk === 'unassigned' };
  try {
    return require('./project-identity').gateAppliesToProject(gate, down.projectKey);
  } catch {
    return gate.legacyUnscoped || pk === down.projectKey;
  }
}

/** The blocking control covering one thumbs-down, or null. */
function coverOf(down, { gates = [], checks = [] }) {
  const linked = checks.find((c) => c.feedbackId && String(c.feedbackId) === String(down.id));
  if (linked) return { kind: 'lesson-check', id: linked.id };
  const found = commandFor(down);
  const command = found ? found.command.slice(0, MAX_MATCH_CHARS) : '';
  if (!command) return null;
  const check = checks.find((c) => c.regex && c.regex.test(command) && checkApplies(c, down));
  if (check) return { kind: 'lesson-check', id: check.id };
  const gate = gates.find((g) => g.regex.test(command));
  return gate ? { kind: 'hard-block-gate', id: gate.id } : null;
}

function nextStep(key, status) {
  if (status !== 'over' && status !== 'within') return null;
  if (key.startsWith('command:')) {
    return 'Give it a blocking check: lesson-to-check promotes it once its backtest earns a block (or 3 thumbs-downs on the same command), or add a gate to config/gates.';
  }
  return 'No command was recorded for these thumbs-downs, so nothing can block them yet: record the command on the next one, or add a claim/reply check or a hard rule for this class.';
}

/**
 * The register. Pure: give it the person's thumbs-downs, the blocking gates and the linked checks.
 * downs: rows with { id, at, tags, context, lastAction|command... } (proof-scorecard loadThumbs shape).
 */
function buildRegister({ downs = [], gates = [], checks = [], tested = new Set(), policy, now = Date.now(), days } = {}) {
  const pol = policy || loadTolerance();
  const windowDays = Math.max(1, Number(days) || pol.windowDays);
  const since = now - windowDays * DAY;
  const warnings = [...(pol.warnings || [])];
  const inWindow = downs
    .filter((d) => d && typeof d === 'object')
    .map((d) => (Number.isFinite(d.at) ? d : { ...d, at: Date.parse(d.timestamp || d.at || '') }))
    .filter((d) => Number.isFinite(d.at) && d.at >= since && d.at <= now)
    .sort((a, b) => a.at - b.at);
  const keepTags = [...pol.severity.critical.tags, ...pol.severity.high.tags];
  const { classes, unclassified, broadTags } = classify(inWindow, { keepTags });
  const rows = [];
  for (const [key, list] of classes) {
    const severity = severityOf(key, list, pol);
    const count = list.length;
    const covers = list.map((d) => coverOf(d, { gates, checks }));
    const covered = covers.filter(Boolean).length;
    const uncovered = count - covered;
    const threshold = pol.tolerance[severity];
    const acceptance = activeAcceptance(key, pol, now, warnings);
    let status;
    if (uncovered === 0) status = 'controlled';
    else if (acceptance) status = 'accepted';
    else status = uncovered >= threshold ? 'over' : 'within';
    const latest = list[list.length - 1];
    rows.push({
      key,
      severity,
      count,
      covered,
      threshold,
      score: WEIGHT[severity] * Math.min(count, 3),
      status,
      controls: [...new Map(covers.filter(Boolean).map((c) => [`${c.kind}:${c.id}`, c])).values()],
      tested: list.filter((d) => tested.has(String(d.id))).length,
      acceptance,
      feedbackIds: list.map(idOf).slice(-10),
      latest: {
        at: new Date(latest.at).toISOString(),
        context: String(latest.context || latest.whatWentWrong || '').replace(/\s+/g, ' ').slice(0, 120),
      },
      next: nextStep(key, status),
    });
  }
  // Ties on score (it saturates at 3 thumbs-downs) are broken by the raw count.
  const order = { over: 0, within: 1, accepted: 2, controlled: 3 };
  rows.sort((a, b) => order[a.status] - order[b.status] || b.score - a.score || b.count - a.count || a.key.localeCompare(b.key));
  const total = new Set(inWindow.map(idOf)).size;
  return {
    generatedAt: new Date(now).toISOString(),
    windowDays,
    tolerance: pol.tolerance,
    severityLists: {
      critical: { tags: pol.severity.critical.tags, commandPatterns: pol.severity.critical.patterns.map((p) => p.source) },
      high: { tags: pol.severity.high.tags, commandPatterns: pol.severity.high.patterns.map((p) => p.source) },
    },
    toleranceHash: pol.hash || null,
    userFile: pol.userFile || null,
    warnings,
    totals: {
      thumbsDown: total,
      classes: rows.length,
      over: rows.filter((r) => r.status === 'over').length,
      within: rows.filter((r) => r.status === 'within').length,
      accepted: rows.filter((r) => r.status === 'accepted').length,
      controlled: rows.filter((r) => r.status === 'controlled').length,
      note: 'A thumbs-down can sit in several classes, so class counts do not add up to thumbsDown.',
    },
    unclassified: {
      count: unclassified.length,
      pct: total ? Math.round((unclassified.length / total) * 1000) / 10 : null,
      ids: unclassified.map(idOf).slice(-10),
    },
    broadTags,
    classes: rows,
  };
}

function formatRegister(reg) {
  const t = reg.totals;
  const lines = [];
  lines.push(`ThumbGate risk register (last ${reg.windowDays} days; tolerance: critical ${reg.tolerance.critical}, high ${reg.tolerance.high}, moderate ${reg.tolerance.moderate} uncovered thumbs-downs before a block is required; policy ${reg.toleranceHash || 'n/a'})`);
  if (!t.thumbsDown) {
    lines.push('No thumbs-downs in the window: nothing to rate. This is not a pass; it means there is no evidence either way.');
    return lines.join('\n');
  }
  lines.push(`${t.thumbsDown} thumbs-downs in ${t.classes} mistake classes: ${t.over} over tolerance, ${t.within} within, ${t.accepted} accepted, ${t.controlled} fully covered by blocking controls.`);
  if (reg.unclassified.count) lines.push(`${reg.unclassified.count} thumbs-downs (${reg.unclassified.pct}%) fit no class (no command, no specific tag) and cannot be rated.`);
  if (reg.broadTags.length) lines.push(`Ignored as too broad to identify a mistake: ${reg.broadTags.map((b) => `${b.tag} (${b.count})`).join(', ')}.`);
  const over = reg.classes.filter((r) => r.status === 'over');
  if (over.length) {
    lines.push('', 'OVER TOLERANCE (a blocking control is required and missing):');
    for (const r of over) {
      lines.push(`- [${r.severity}] ${r.key}: ${r.count - r.covered} of ${r.count} uncovered (limit ${r.threshold})${r.tested ? `, ${r.tested} with a linked test (not a block)` : ''}. Latest ${r.latest.at.slice(0, 10)}: ${r.latest.context || '(no context)'}`);
      lines.push(`  ids: ${r.feedbackIds.join(', ')}`);
      lines.push(`  next: ${r.next}`);
    }
  } else {
    lines.push('', 'No class is over tolerance.');
  }
  const within = reg.classes.filter((r) => r.status === 'within').slice(0, 10);
  if (within.length) {
    lines.push('', 'Within tolerance (watch):');
    for (const r of within) lines.push(`- [${r.severity}] ${r.key}: ${r.count - r.covered} uncovered of ${r.threshold}`);
  }
  const accepted = reg.classes.filter((r) => r.status === 'accepted');
  if (accepted.length) {
    lines.push('', 'Accepted risks (no block; written acceptance):');
    for (const r of accepted) lines.push(`- [${r.severity}] ${r.key}: ${r.count - r.covered} uncovered. Owner ${r.acceptance.owner}, until ${r.acceptance.expires.slice(0, 10)}: ${r.acceptance.reason}`);
  }
  const controlled = reg.classes.filter((r) => r.status === 'controlled').slice(0, 10);
  if (controlled.length) {
    lines.push('', 'Controlled (a blocking check exists):');
    for (const r of controlled) lines.push(`- [${r.severity}] ${r.key}: ${r.count}, ${r.controls.map((c) => `${c.kind}${c.id ? ` ${c.id}` : ''}`).join('; ')}`);
  }
  for (const w of reg.warnings) lines.push(`warning: ${w}`);
  return lines.join('\n');
}

function parseDays(argv) {
  const i = argv.findIndex((a) => a === '--days' || a.startsWith('--days='));
  if (i === -1) return undefined;
  const raw = argv[i].includes('=') ? argv[i].split('=')[1] : argv[i + 1];
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function main(argv = process.argv.slice(2), { env = process.env, now = Date.now(), stores, out = process.stdout } = {}) {
  const dirs = stores || sc.listStores({ env });
  const downs = sc.loadThumbs(dirs, { env }).filter((t) => t.sig === 'down');
  const { checks, tested } = loadControls(dirs);
  const reg = buildRegister({
    downs,
    gates: sc.loadGatePatterns(dirs),
    checks,
    tested,
    policy: loadTolerance({ env }),
    now,
    days: parseDays(argv),
  });
  out.write(argv.includes('--json') ? `${JSON.stringify(reg, null, 2)}\n` : `${formatRegister(reg)}\n`);
  const code = argv.includes('--strict') && reg.totals.over > 0 ? 2 : 0;
  return code;
}

// Pause pre-commitment at session start (SaferAI 2.2.4). Pure: turns a register into reminder lines. Only classes over
// tolerance appear; accepted and controlled classes never do. The agent is told to stop autonomous work in that class
// until it has a blocking check or an owned, expiring acceptance. It is a notice, not a block: refusing tool calls is
// gate logic and stays with gates-engine and lesson-to-check.
function pauseNotice(reg, { max = 5 } = {}) {
  const over = (reg && Array.isArray(reg.classes) ? reg.classes : []).filter((c) => c.status === 'over');
  if (over.length === 0) return [];
  const lines = [
    `ThumbGate risk pause: ${over.length} mistake class${over.length === 1 ? ' is' : 'es are'} over the declared risk tolerance with no blocking check.`,
    'Do not act autonomously in these classes. Ask the person first, or add a blocking check (thumbgate lesson-to-check) or an owned, expiring acceptance in risk-tolerance.json:',
  ];
  over.slice(0, max).forEach((c, i) => {
    lines.push(`  ${i + 1}. ${c.key} (${c.severity}, ${c.count - c.covered} uncovered, tolerance ${c.threshold})`);
  });
  if (over.length > max) lines.push(`  ...and ${over.length - max} more: thumbgate risk-register`);
  return lines;
}

// With `cwd`, only thumbs-down given in that project count (the status line's per-project rule,
// statusline-human-counts.collectHumanRows). A session on Teams work no longer opens with a pause about another repo's
// mistakes (field report, 7 Dec 2026: "the Dayglass risk pause on Teams work"). Without `cwd` every store counts.
function projectDowns(downs, { cwd, env }) {
  if (!cwd) return downs;
  try {
    const mine = new Set(require('./statusline-human-counts').collectHumanRows({ cwd, env }).rows.map((r) => r && r.id).filter(Boolean).map(String));
    return downs.filter((d) => mine.has(String(d.id)));
  } catch {
    return []; // cannot tell which project a thumb belongs to: say nothing rather than pause on another project's mistakes
  }
}

function sessionPauseLines({ env = process.env, now = Date.now(), stores, cwd } = {}) {
  if (env.THUMBGATE_RISK_PAUSE === '0') return [];
  const dirs = stores || sc.listStores({ env });
  const downs = projectDowns(sc.loadThumbs(dirs, { env }).filter((t) => t.sig === 'down'), { cwd, env });
  if (downs.length === 0) return [];
  const { checks, tested } = loadControls(dirs);
  const policy = loadTolerance({ env });
  const reg = buildRegister({ downs, gates: sc.loadGatePatterns(dirs), checks, tested, policy, now, days: policy.windowDays });
  return pauseNotice(reg);
}

if (require.main === module) process.exitCode = main();

module.exports = {
  DEFAULT_TOLERANCE, WEIGHT, BROAD_SHARE, NESTED_QUANTIFIER, PROVENANCE_TAGS, MAX_ACCEPT_DAYS, stripCdPrefix, headCommand, tagsOf, loadTolerance, acceptances, commandFor, classify, severityOf, loadControls, coverOf,
  checkApplies, buildRegister, formatRegister, parseDays, main, pauseNotice, sessionPauseLines, commandSeverity, activeAcceptance,
};
