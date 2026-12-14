'use strict';

// brief — a pre-task packet for an agent, and pinned rules that are checked against the code.
//   thumbgate brief "<task>" [--limit=5] [--json]     lessons that fit the task + pinned rules + their drift status
//   thumbgate brief pin "<rule>" [--must-match <file>:<regex>] [--must-not-match <file>:<regex>]
//   thumbgate brief pins                               list pins with drift status
//   thumbgate brief unpin <id>
//   thumbgate brief verify [--json]                    exit 1 when a pin has drifted
//
// A pin is a rule a person wants every agent to know before it starts ("tenant id comes from the session, never the
// request"). A pin with a check also says what the code must (or must not) contain, so a pin that no longer matches
// the code is reported as drifted instead of being trusted. Pins live in <repo>/.thumbgate/pins.json. Everything
// printed passes through the canonical secret redaction. Read-only except `pin` and `unpin`, which write pins.json.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { withFileLedgerLock } = require('./file-ledger-lock');
const { redactSecrets } = require('./secret-redaction');

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PATTERN = 200;
const MAX_RULE = 300;
const MATCH_TIMEOUT_MS = 250;

// A path is outside the repo when it is '..' itself or starts with '../' (a file named '..auth.js' is fine).
function escapes(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

// Regex test with a time limit, so a pattern like (a+)+$ cannot hang verify.
function safeTest(pattern, text) {
  return vm.runInNewContext('new RegExp(p).test(t)', { p: pattern, t: text }, { timeout: MATCH_TIMEOUT_MS });
}

function clean(text, max = 200) {
  const one = redactSecrets(String(text == null ? '' : text)).replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function pinsPath(root) {
  return path.join(root, '.thumbgate', 'pins.json');
}

// A missing pins file is an empty list. A file that exists but cannot be read or parsed throws, so `verify` fails
// and `pin` never overwrites a damaged store with a single new rule.
function readPins(root) {
  let raw;
  try {
    raw = fs.readFileSync(pinsPath(root), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw new Error(`cannot read ${pinsPath(root)}: ${err.message}`);
  }
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error(`${pinsPath(root)} is not valid JSON; fix or remove it`); }
  if (!data || !Array.isArray(data.pins)) throw new Error(`${pinsPath(root)} has no "pins" list; fix or remove it`);
  return data.pins.filter((p) => p && p.id && p.rule);
}

/** The repository root for `dir`: the nearest parent holding .git or an existing pins file; `dir` when none. */
function findRoot(dir) {
  let cur = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(cur, '.git')) || fs.existsSync(pinsPath(cur))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(dir);
    cur = up;
  }
}

function writePins(root, pins) {
  const file = pinsPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, pins }, null, 2)}\n`);
}

/** "<file>:<regex>" → { file, pattern }; the file must stay inside the repository. */
function parseCheckSpec(spec, root) {
  const text = String(spec || '');
  const at = text.indexOf(':');
  if (at <= 0 || at === text.length - 1) throw new Error('A check looks like <file>:<regex>');
  const file = text.slice(0, at);
  const pattern = text.slice(at + 1);
  const abs = path.resolve(root, file);
  const rel = path.relative(root, abs);
  if (path.isAbsolute(file) || escapes(rel)) throw new Error('A check file must be inside this repository');
  if (pattern.length > MAX_PATTERN) throw new Error(`A check pattern is at most ${MAX_PATTERN} characters`);
  new RegExp(pattern); // throws on a bad pattern
  return { file: rel.split(path.sep).join('/'), pattern };
}

function pinId(rule) {
  return `pin_${crypto.createHash('sha256').update(rule).digest('hex').slice(0, 10)}`;
}

function addPin(root, rule, { mustMatch, mustNotMatch, now = Date.now() } = {}) {
  const text = clean(rule, MAX_RULE);
  if (!text) throw new Error('A pin needs a rule');
  const pin = { id: pinId(text), rule: text, addedAt: new Date(now).toISOString() };
  if (mustMatch) pin.mustMatch = parseCheckSpec(mustMatch, root);
  if (mustNotMatch) pin.mustNotMatch = parseCheckSpec(mustNotMatch, root);
  withFileLedgerLock(`${pinsPath(root)}.lock`, () => {
    const pins = readPins(root).filter((p) => p.id !== pin.id);
    pins.push(pin);
    writePins(root, pins);
  });
  return pin;
}

function removePin(root, id) {
  return withFileLedgerLock(`${pinsPath(root)}.lock`, () => {
    const pins = readPins(root);
    const next = pins.filter((p) => p.id !== id);
    if (next.length === pins.length) return false;
    writePins(root, next);
    return true;
  });
}

function readInside(root, file) {
  const abs = path.resolve(root, file);
  const rel = path.relative(root, abs);
  if (escapes(rel)) return { error: 'outside the repository' };
  try {
    // Follow symlinks before reading: the real file must still be inside the real repository.
    const realRoot = fs.realpathSync(root);
    const realAbs = fs.realpathSync(abs);
    if (escapes(path.relative(realRoot, realAbs))) return { error: 'outside the repository' };
    const stat = fs.statSync(realAbs);
    if (!stat.isFile()) return { error: 'not a file' };
    if (stat.size > MAX_FILE_BYTES) return { error: 'file too large to check' };
    return { text: fs.readFileSync(realAbs, 'utf8') };
  } catch { return { error: 'file not found' }; }
}

/** status: ok (checks pass), drifted (a check fails), unchecked (a pin with no check). */
function verifyPin(root, pin) {
  const problems = [];
  const run = (spec, wantMatch) => {
    if (!spec) return;
    const read = readInside(root, spec.file);
    if (read.error) { problems.push(`${spec.file}: ${read.error}`); return; }
    let hit = false;
    try { hit = safeTest(spec.pattern, read.text); } catch { problems.push(`${spec.file}: bad or too slow pattern`); return; }
    if (wantMatch && !hit) problems.push(`${spec.file} no longer matches /${spec.pattern}/`);
    if (!wantMatch && hit) problems.push(`${spec.file} now matches /${spec.pattern}/, which this pin forbids`);
  };
  run(pin.mustMatch, true);
  run(pin.mustNotMatch, false);
  const checked = Boolean(pin.mustMatch || pin.mustNotMatch);
  return { id: pin.id, rule: clean(pin.rule, MAX_RULE), status: !checked ? 'unchecked' : problems.length ? 'drifted' : 'ok', problems: problems.map((p) => clean(p)) };
}

function verifyAll(root) {
  return readPins(root).map((p) => verifyPin(root, p));
}

// Lessons are filtered to the repository's project (the same project filter the hooks use) and, when a four-field
// scope is given (--scope '{"entityId":..,"projectId":..,"processId":..,"sessionId":..}'), to that scope, so a brief
// never shows another project's or another user's lessons.
function findLessons(task, { limit = 5, feedbackDir, root = process.cwd(), scope } = {}) {
  try {
    const { retrieveRelevantLessons } = require('./lesson-retrieval');
    const dir = feedbackDir || require('./feedback-paths').resolveFeedbackDir();
    const options = { maxResults: limit, feedbackDir: dir, cwd: root };
    if (scope) { options.scope = scope; options.requireScope = true; }
    return retrieveRelevantLessons('Task', task, options).map((l) => ({
      id: l.id,
      kind: require('./prompt-lessons').lessonSignal(l) === 'up' ? 'repeat' : 'avoid',
      title: clean(l.title, 120),
      detail: clean(l.content, 220),
    }));
  } catch { return []; }
}

function buildBrief({ root = process.cwd(), task, limit = 5, feedbackDir, scope } = {}) {
  const pins = verifyAll(root);
  const lessons = task ? findLessons(task, { limit, feedbackDir, root, scope }) : [];
  return { task: clean(task, 300), pins, lessons, drifted: pins.filter((p) => p.status === 'drifted').length };
}

function formatBrief(b) {
  const lines = ['# ThumbGate brief', ''];
  if (b.task) lines.push(`Task: ${b.task}`, '');
  lines.push('## Pinned rules', '');
  if (!b.pins.length) lines.push('- none pinned (`thumbgate brief pin "<rule>"`)');
  for (const p of b.pins) {
    const tag = p.status === 'drifted' ? ' **DRIFTED, do not trust until re-checked**' : p.status === 'ok' ? ' (checked against the code)' : '';
    lines.push(`- ${p.rule}${tag}`);
    for (const why of p.problems) lines.push(`  - ${why}`);
  }
  lines.push('', '## Lessons that fit this task', '');
  if (!b.lessons.length) lines.push(b.task ? '- no stored lessons matched' : '- pass a task to retrieve lessons');
  for (const l of b.lessons) lines.push(`- ${l.kind === 'avoid' ? 'Avoid' : 'Repeat'}: ${l.title}${l.detail && l.detail !== l.title ? ` (${l.detail})` : ''}`);
  lines.push('', '_Read this before you act. ThumbGate still checks each tool call; this packet only tells you what it already knows._');
  return lines.join('\n');
}

function flag(argv, name) {
  const hit = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (hit < 0) return undefined;
  if (argv[hit].includes('=')) return argv[hit].slice(argv[hit].indexOf('=') + 1);
  const next = argv[hit + 1];
  return next && !next.startsWith('--') ? next : true;
}

function positionals(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) { if (argv[i] !== '--json' && !argv[i].includes('=') && argv[i + 1] && !argv[i + 1].startsWith('--')) i += 1; continue; }
    out.push(argv[i]);
  }
  return out;
}

function run(argv = [], { root: given = process.cwd(), feedbackDir } = {}) {
  const root = findRoot(given);
  const [sub, ...rest] = positionals(argv);
  const json = argv.includes('--json');
  try {
    if (sub === 'pin') {
      const rule = rest.join(' ');
      const pin = addPin(root, rule, { mustMatch: flag(argv, 'must-match'), mustNotMatch: flag(argv, 'must-not-match') });
      return { code: 0, out: json ? redactSecrets(JSON.stringify(pin, null, 2)) : `Pinned ${pin.id}: ${pin.rule}` };
    }
    if (sub === 'unpin') {
      const ok = removePin(root, rest[0]);
      return { code: ok ? 0 : 1, out: ok ? `Removed ${rest[0]}` : `No pin ${rest[0] || ''}`.trim() };
    }
    if (sub === 'pins' || sub === 'verify') {
      const results = verifyAll(root);
      const drifted = results.filter((r) => r.status === 'drifted').length;
      const text = results.length
        ? results.map((r) => `${r.status.padEnd(9)} ${r.id}  ${r.rule}${r.problems.length ? `\n          ${r.problems.join('\n          ')}` : ''}`).join('\n')
        : 'No pins. Add one with: thumbgate brief pin "<rule>" [--must-match file:regex]';
      return { code: sub === 'verify' && drifted ? 1 : 0, out: json ? redactSecrets(JSON.stringify({ pins: results, drifted }, null, 2)) : text };
    }
    const task = [sub, ...rest].filter(Boolean).join(' ');
    const limit = Math.max(1, Math.min(10, Number(flag(argv, 'limit')) || 5));
    let scope;
    if (typeof flag(argv, 'scope') === 'string') {
      try { scope = JSON.parse(flag(argv, 'scope')); } catch { throw new Error('--scope must be JSON like {"entityId":"..","projectId":"..","processId":"..","sessionId":".."}'); }
    }
    const brief = buildBrief({ root, task, limit, feedbackDir, scope });
    return { code: 0, out: json ? redactSecrets(JSON.stringify(brief, null, 2)) : formatBrief(brief) };
  } catch (err) {
    return { code: 1, out: `thumbgate brief: ${clean(err.message)}` };
  }
}

module.exports = { clean, pinsPath, findRoot, findLessons, readPins, parseCheckSpec, addPin, removePin, verifyPin, verifyAll, buildBrief, formatBrief, run };
