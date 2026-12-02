'use strict';

// Goldfish check: can a lesson be used by a session that never saw the chat that wrote it?
//
// Google's Elephant-Goldfish Model (opensource.googleblog.com, Oct 2026) splits AI work in two: the Elephant holds the
// long context, and a Goldfish is a fresh session with zero context whose job is to read the written-down result cold.
// If the Goldfish can't explain it back, the writing leaned on context it never had. ThumbGate's lessons are exactly
// that hand-off: a thumbs-down is written in one session and read by the next one, which never saw the chat. So every
// lesson is run through the same three Goldfish validators, adapted to a lesson:
//
//   - comprehension: does it stand on its own? Fails when it is too thin to say anything, points at the chat that wrote
//     it ("your last message", "as I said"), or records that nobody knows what was wrong.
//   - readiness (mistakes only): is there something to do next time, and is it more than the mistake restated?
//   - concrete: does it name anything a check could match (a file, command, URL, tool, PR number, identifier)? A lesson
//     with nothing concrete can only ever be advice; it can't become a backtested check (scripts/lesson-to-check.js, which
//     is the adversarial step: a check blocks only after its backtest passes).
//
// Report-only. It never edits, demotes or deletes a lesson; rewrite or retire the flagged ones yourself.
//
//   thumbgate lesson-goldfish [--json] [--all] [--all-projects]

const MIN_WORDS = 6;
const LIST_LIMIT = 20;

const LABEL_PREFIX = /^\s*(?:MISTAKE|SUCCESS|LEARNING|ERROR)\s*:\s*/i;
const SECTION_LABEL = /\b(?:What went wrong|What worked|How to avoid|Approach|Action needed|Context|Lesson)\s*:\s*/gi;

// Phrases a reader can only resolve by seeing the conversation that produced the lesson.
const POINTS_AT_CHAT = new RegExp([
  String.raw`\b(?:your|my|the) (?:last|previous|earlier) (?:message|reply|answer|response|turn)\b`,
  String.raw`\byour (?:message|reply|answer|response)\b`,
  String.raw`\bthis (?:reply|message|answer|response)\b`,
  String.raw`\b(?:see|as|mentioned|shown|said) above\b`,
  String.raw`\bas (?:i|we) (?:said|discussed|mentioned)\b`,
  String.raw`\blike (?:i|we) said\b`,
  String.raw`\b(?:what|like|as) i told you\b`,
  String.raw`\bsame (?:thing|mistake|problem) as (?:before|last time)\b`,
  String.raw`\b(?:like|as) (?:before|last time)\b`,
  String.raw`\bthumbs?[ -]?down (?:was )?for\b`,
].join('|'), 'i');

// The lesson admits nobody knows what went wrong, so a fresh reader can't learn anything from it.
const CAUSE_UNKNOWN = /\b(?:did ?n[o']t say (?:what|why)|didn't say (?:what|why)|no reason (?:was )?given|reason unknown|unknown reason|no details? given)\b/i;

// Something to do next time, said as a rule.
const RULE_WORDS = /\b(?:never|always|do not|don't|dont|must|only|before|instead|use|run|check|verify|ask|stop|avoid|prefer|keep|make sure|require|confirm|test|show|send|set|wait)\b/i;

// A copied fix still teaches when the mistake was itself written as a rule ("Never unlink billing ...").
// Kept narrower than RULE_WORDS: a fresh-model Goldfish read of 80 real lessons rated 10 of 14 copied fixes
// with these words actionable and 1 of 3 without them (lesson-goldfish --fresh-model, 2026-12-02).
const IMPERATIVE = /\b(?:never|always|do not|don't|dont|must|instead|make sure|stop)\b/i;

// Anything a check could match.
const CONCRETE = [
  /(?:^|[\s`'"(])(?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,8}(?=$|[\s`'"),:;.])/i, // path/with/file.ext
  /\b[\w-]+\.(?:js|ts|tsx|jsx|py|sh|json|ya?ml|md|toml|sql|rb|go|rs|java|kt|swift|css|html)\b/i, // file.ext
  /https?:\/\/\S+/i,
  /`[^`\n]{2,}`/,
  /(?:^|\s)--?[a-z][\w-]+/i, // a flag
  /#\d{2,}/, // PR or issue number
  /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/, // ENV_VAR
  /\b[a-z]+[A-Z]\w*\b/, // camelCase identifier
  /\b(?:git|gh|npm|npx|node|yarn|pnpm|curl|rm|mv|cp|docker|kubectl|psql|sqlite3|python3?|pip|make|terraform|railway|vercel|ssh|scp|chmod|sed|grep)\s+[\w.@/:-]+/i,
  /\b(?:Bash|Edit|Write|MultiEdit|Read|WebFetch|Task|NotebookEdit)\b/,
  /\bmcp__\w+/,
];

function str(v) { return typeof v === 'string' ? v : ''; }

function signalOf(lesson) {
  const s = String(lesson.signal || lesson.feedback || '').toLowerCase();
  if (/^(?:negative|down|thumbs?[_-]?down)$/.test(s)) return 'down';
  if (/^(?:positive|up|thumbs?[_-]?up)$/.test(s)) return 'up';
  const cat = String(lesson.category || '').toLowerCase();
  if (cat === 'error' || /^\s*MISTAKE\s*:/i.test(str(lesson.title))) return 'down';
  if (cat === 'learning' || /^\s*SUCCESS\s*:/i.test(str(lesson.title))) return 'up';
  return 'unknown';
}

function clean(text) {
  return str(text).replace(LABEL_PREFIX, '').replace(SECTION_LABEL, ' ').replace(/\s+/g, ' ').trim();
}

/** The lesson's words, with labels stripped and the title dropped when the body already repeats it. */
function lessonText(lesson) {
  const parts = [];
  for (const key of ['title', 'content', 'whatWentWrong', 'whatWorked', 'whatToChange', 'howToAvoid']) {
    const c = clean(lesson[key]).replace(/\.{3}$/, '');
    if (!c) continue;
    if (parts.some((p) => p.includes(c))) continue;
    for (let i = parts.length - 1; i >= 0; i -= 1) if (c.includes(parts[i])) parts.splice(i, 1);
    parts.push(c);
  }
  return parts.join(' ');
}

function words(text) {
  return str(text).match(/[A-Za-z][A-Za-z'-]{2,}/g) || [];
}

function normalized(text) {
  return clean(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The fix to apply next time, or '' when the lesson has none. */
function fixText(lesson) {
  const direct = clean(lesson.whatToChange) || clean(lesson.howToAvoid);
  if (direct) return direct;
  const m = /How to avoid\s*:\s*([^]*?)(?:\s+(?:Action needed|Context)\s*:|$)/i.exec(str(lesson.content));
  return m ? m[1].trim() : '';
}

function mistakeText(lesson) {
  const www = clean(lesson.whatWentWrong);
  if (www) return www;
  const m = /What went wrong\s*:\s*([^]*?)(?:\s+(?:How to avoid|Action needed|Context)\s*:|$)/i.exec(str(lesson.content));
  return m ? m[1].trim() : clean(lesson.title);
}

/**
 * Run one lesson through the three Goldfish checks. Returns { signal, problems: [{ check, reason }], concrete }.
 * `concrete` is reported separately: a thumbs-up or a judgment call can be a good lesson without naming a file.
 */
function checkLesson(lesson) {
  const text = lessonText(lesson);
  const signal = signalOf(lesson);
  const problems = [];
  const n = words(text).length;
  if (n < MIN_WORDS) {
    problems.push({ check: 'comprehension', reason: `too thin to say anything on its own (${n} words)` });
  }
  const pointer = POINTS_AT_CHAT.exec(text);
  if (pointer) {
    problems.push({ check: 'comprehension', reason: `points at the chat that wrote it ("${pointer[0]}")` });
  }
  if (CAUSE_UNKNOWN.test(text)) {
    problems.push({ check: 'comprehension', reason: 'records that nobody said what was wrong' });
  }
  if (signal === 'down') {
    const fix = fixText(lesson);
    const mistake = mistakeText(lesson);
    if (!fix && !RULE_WORDS.test(text)) {
      problems.push({ check: 'readiness', reason: 'says what went wrong but not what to do next time' });
    } else if (fix && mistake && normalized(fix) && normalized(mistake).startsWith(normalized(fix)) && !IMPERATIVE.test(fix)) {
      // An exact or truncated copy of the mistake. A fix that starts with the mistake and then adds what to do is fine.
      problems.push({ check: 'readiness', reason: 'the "what to change" just repeats the mistake' });
    } else if (!fix && RULE_WORDS.test(text) && n < MIN_WORDS * 2) {
      problems.push({ check: 'readiness', reason: 'no separate fix, and too short to carry one' });
    }
  }
  const concrete = CONCRETE.some((re) => re.test(text));
  return { signal, problems, concrete };
}

function isActive(lesson) {
  return lesson && !lesson.pruned && lesson.demoted !== true;
}

function title(lesson) {
  return (clean(lesson.title) || clean(lesson.content) || '').slice(0, 100);
}

/** Check every active lesson. */
function auditLessons(lessons) {
  const report = { checked: 0, pass: 0, comprehension: 0, readiness: 0, concrete: 0, mistakesWithNothingConcrete: 0, flagged: [] };
  for (const lesson of lessons || []) {
    if (!isActive(lesson)) continue;
    report.checked += 1;
    const r = checkLesson(lesson);
    if (r.concrete) report.concrete += 1;
    else if (r.signal === 'down') report.mistakesWithNothingConcrete += 1;
    if (r.problems.some((p) => p.check === 'comprehension')) report.comprehension += 1;
    if (r.problems.some((p) => p.check === 'readiness')) report.readiness += 1;
    if (r.problems.length === 0) report.pass += 1;
    else report.flagged.push({ id: String(lesson.id || ''), signal: r.signal, title: title(lesson), problems: r.problems });
  }
  return report;
}

function pct(a, b) { return b ? Math.round((a / b) * 100) : 100; }

function format(report, { all = false, allProjects = false } = {}) {
  if (report.checked === 0) {
    return allProjects
      ? 'Goldfish check: no lessons saved yet.'
      : 'Goldfish check: no lessons saved for this project. Run it inside the project folder, or add --all-projects to check every lesson on this machine.';
  }
  const lines = [
    `Goldfish check: ${report.checked} lessons read as a fresh session would read them, with no chat history.`,
    `  ${report.pass} pass (${pct(report.pass, report.checked)}%).`,
    `  ${report.comprehension} don't stand on their own (too thin, point at the chat, or no known cause).`,
    `  ${report.readiness} mistakes have no usable fix (none written, or the fix repeats the mistake).`,
    `  ${report.concrete} name something a check could match; ${report.mistakesWithNothingConcrete} mistakes name nothing concrete, so they stay advice.`,
  ];
  const shown = all ? report.flagged : report.flagged.slice(0, LIST_LIMIT);
  for (const f of shown) {
    lines.push(`  ${f.id.slice(0, 12).padEnd(12)}  ${f.signal === 'down' ? '👎' : f.signal === 'up' ? '👍' : '? '}  ${f.title}`);
    for (const p of f.problems) lines.push(`      ${p.check}: ${p.reason}`);
  }
  if (!all && report.flagged.length > LIST_LIMIT) lines.push(`  ... and ${report.flagged.length - LIST_LIMIT} more (--all lists every one)`);
  if (report.flagged.length) {
    lines.push('Rewrite each flagged lesson so a session that never saw the chat knows what happened and what to do instead,');
    lines.push('or retire it with `thumbgate lesson-consolidate`. Report only: nothing was changed.');
  }
  return lines.join('\n');
}

function readLessons({ cwd = process.cwd(), allProjects = false, env = process.env } = {}) {
  const { resolveFeedbackDir } = require('./feedback-paths');
  const { resolveLocalProject } = require('./project-identity');
  const dir = resolveFeedbackDir({ cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
  const projectKey = resolveLocalProject(cwd).projectKey;
  const { readProjectRows } = require('./project-catalog');
  if (!allProjects) return readProjectRows(dir, 'memory-log.jsonl', { projectKey });
  // --all-projects: this store (including older lessons saved before they carried a project) plus every other
  // store this machine registered (feedback-store-registry), minus excluded stores and projects. One row per id.
  const registry = require('./feedback-store-registry');
  const path = require('path');
  const dirs = [...new Set([dir, ...registry.listStores(env).map((s) => s.dir)].map((d) => path.resolve(d)))];
  const excludedKey = registry.projectKeyFilter(env);
  const seen = new Set();
  const rows = [];
  for (const d of dirs) {
    if (d !== path.resolve(dir) && registry.isExcludedStore(d, env)) continue;
    for (const row of readProjectRows(d, 'memory-log.jsonl', {})) {
      if (row && row.projectKey && excludedKey(row.projectKey)) continue;
      const id = row && row.id != null ? String(row.id) : '';
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      rows.push(row);
    }
  }
  return rows;
}

function run({ cwd = process.cwd(), json = false, all = false, allProjects = false, env = process.env } = {}) {
  const report = auditLessons(readLessons({ cwd, allProjects, env }));
  if (json) return JSON.stringify(report, null, 2);
  return format(report, { all, allProjects });
}

/** --fresh-model: a zero-context model reads each lesson (scripts/lesson-goldfish-model.js). Dry run unless send. */
async function runFreshModel({ cwd = process.cwd(), json = false, all = false, allProjects = false, send = false, args = {}, env = process.env, fetchImpl } = {}) {
  const model = require('./lesson-goldfish-model');
  const result = await model.runFreshModel({ rows: readLessons({ cwd, allProjects, env }), send, env, args, ...(fetchImpl ? { fetchImpl } : {}) });
  return json ? JSON.stringify(result, null, 2) : model.formatFreshModel(result, { all });
}

module.exports = { checkLesson, auditLessons, lessonText, format, readLessons, run, runFreshModel };
