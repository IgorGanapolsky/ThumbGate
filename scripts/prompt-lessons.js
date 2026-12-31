#!/usr/bin/env node
'use strict';

// AGENT-3667, 24 Nov 2026 (faults brief, item B): lessons used to arrive only after the miss. This UserPromptSubmit
// step reads the prompt, picks the top three stored lessons that match its topic, prints them as context before the
// agent's first tool call, and logs each injection to lesson-injections.jsonl (the log fault D measures from).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_PROMPT_LESSONS = 3;
const MAX_LESSON_CHARS = 220;
const RELATIVE_CUTOFF = 0.5;
const INJECTION_LOG = 'lesson-injections.jsonl';
// Opt-in holdout (after Gao & Bi, "What Is a Theory Worth to an LLM Solver?", arXiv 2611.34751, Meta, Nov 2026):
// the paper only trusts a theory's value when it is measured against a no-theory arm on the same problems. Here,
// THUMBGATE_LESSON_HOLDOUT=0.1 holds back the matched lessons on about 1 prompt in 10, logs them with
// heldOut: true, and prints nothing, so `lesson-effect` can compare how often the same mistake came back with and
// without the lesson. Off by default. Capped at 0.5. Only the prompt reminder is held back: gates still enforce.
const MAX_HOLDOUT = 0.5;
// Opt-in lesson dose (after Hochlehnert et al., "Video models are in-context learners", arXiv 2611.40122, Nov 2026):
// error fell as in-context examples were added, but on harder tasks the curve was U-shaped and extra examples
// interfered. THUMBGATE_LESSON_DOSE=on shows 1, 2 or 3 lessons per session (hashed, so a session keeps its dose);
// a comma list such as 1,3 picks the doses. The top lesson is the same in every arm (selection is greedy), so
// `lesson-effect` can compare how often that lesson's mistake came back as the number shown beside it changes.
const MAX_DOSE = 5;
const DEFAULT_DOSES = [1, 2, 3];
const STOP_WORDS = new Set([
  'about', 'after', 'again', 'also', 'always', 'because', 'before', 'being', 'could', 'does', 'doing', 'done', 'each',
  'from', 'have', 'here', 'into', 'just', 'like', 'make', 'more', 'need', 'only', 'other', 'over', 'please', 'should',
  'some', 'that', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'want', 'what', 'when', 'where',
  'which', 'will', 'with', 'would', 'your', 'thumbs', 'thumb', 'down', 'work', 'thing',
  // 9 Dec 2026 field report: a status-line lesson was shown because both it and the prompt said "ThumbGate". The
  // project's own name appears in nearly every lesson and prompt here, so it says nothing about the topic.
  'thumbgate', 'claude', 'agent', 'agents', 'lesson', 'lessons',
  // Issue #6310 item 4: drop legacy thumbs-up template words so they never match unrelated prompts.
  'worked', 'approved', 'approach', 'blocked',
]);

const LOG_STOP_WORDS = new Set([...STOP_WORDS].filter((w) => !['worked', 'approved', 'approach', 'blocked'].includes(w)));

function injectionTerms(text) {
  const seen = new Set();
  for (const word of String(text || '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length >= 4 && !LOG_STOP_WORDS.has(word)) seen.add(word);
  }
  return [...seen];
}

// What the person is asking, not what they pasted. A grading prompt that quotes a long report (with "Teams" and
// "deploys" in it) pulled in lessons about those topics (field report, 9 Dec 2026). Pasted blocks, code fences, quoted
// lines and links carry other people's words; a long prompt keeps its opening and its closing, where the ask is.
const TASK_HEAD_CHARS = 700;
const TASK_TAIL_CHARS = 300;
function taskText(prompt) {
  let text = String(prompt || '')
    .replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content[^>]*>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .trim();
  if (text.length > TASK_HEAD_CHARS + TASK_TAIL_CHARS) text = `${text.slice(0, TASK_HEAD_CHARS)}\n${text.slice(-TASK_TAIL_CHARS)}`;
  return text;
}

function promptTerms(prompt) {
  const seen = new Set();
  for (const word of String(prompt || '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length >= 4 && !STOP_WORDS.has(word)) seen.add(word);
  }
  return [...seen];
}

function lessonText(lesson) {
  const { lessonDisplayText } = require('./lesson-hook-relevance');
  return lessonDisplayText(lesson);
}

function lessonTags(lesson) {
  return (Array.isArray(lesson.tags) ? lesson.tags : []).map((tag) => String(tag).toLowerCase());
}

// A tag hit counts double: a lesson tagged "dotloop" is about dotloop even when its sentence is short. Only a tag that
// names a topic counts: "verify" or "deploy" tags sit on lessons about everything.
// `weights` (term -> 0.25..1) lowers a word that a large share of the stored lessons contain, since a word in most
// lessons says little about which of them fits this task. Absent on a small store, where every word is rare enough.
function scorePromptLesson(lesson, terms, weights = null, promptWords = terms.length) {
  const { specificTags } = require('./lesson-effect');
  const text = lessonText(lesson).toLowerCase();
  const tags = specificTags(lesson.tags);
  let score = 0;
  let tagHit = false;
  let matched = 0;
  let longTagHit = false;
  for (const term of terms) {
    const weight = weights && weights.get(term) ? weights.get(term) : 1;
    if (tags.some((tag) => tag === term || tag.includes(term))) { score += 2 * weight; tagHit = true; matched += 1; if (term.length >= 7) longTagHit = true; }
    // A long word (an identifier like "orderservice") says more than a short common one ("review", "ready").
    else if (hasWord(text, term)) { score += (term.length >= 8 ? 2 : 1) * weight; matched += 1; }
  }
  // 14 Dec 2026 field report: unrelated administrative and notebook lessons were shown during PR work because one tag word
  // ("price", "score") also appears in code talk. A lone tag hit now needs a distinctive word (7+ letters, like
  // "dotloop"); a short one needs a second shared word, unless the prompt itself has only one or two words (counted before stop words are dropped).
  // 9 Dec 2026 field report: a Jira lesson and a file lesson were pasted into unrelated work because each shared two
  // ordinary words ("review", "ready") with the prompt. Without a tag hit, a match now needs three words' worth:
  // three ordinary shared words, or one long identifier plus one more.
  const base = (tagHit && matched < 2 && !longTagHit && promptWords > 2)
    ? (score >= 3 ? score : 0)
    : (tagHit || score >= 3 ? score : 0);
  return base > 0 && Number(lesson.strength) === 2 ? base * 1.25 : base;
}

const IDF_MIN_LESSONS = 20;
function termWeights(lessons, terms) {
  const pool = (Array.isArray(lessons) ? lessons : []).filter((lesson) => lesson && !lesson.pruned && !lesson.demoted);
  if (pool.length < IDF_MIN_LESSONS) return null;
  const texts = pool.map((lesson) => lessonText(lesson).toLowerCase());
  const weights = new Map();
  for (const term of terms) {
    const share = texts.filter((text) => hasWord(text, term)).length / pool.length;
    weights.set(term, share > 0.3 ? 0.25 : share > 0.1 ? 0.5 : 1);
  }
  return weights;
}

// Whole words, so "app" does not match "apply" and "log" does not match "login".
function hasWord(text, term) {
  return new RegExp(`(?:^|[^a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`).test(text);
}

function wordSet(text) {
  return new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
}

function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return shared / (a.size + b.size - shared);
}

// Which way a lesson points. A promoted memory row has no `signal`: it says SUCCESS or MISTAKE in its title, positive
// or negative in its tags, and learning or error as its category. Reading only `signal` printed every thumbs-up
// memory as "Avoid" (9 Dec 2026 field report).
function lessonSignal(lesson) {
  const said = String(lesson.signal || lesson.feedback || '');
  if (said) return /up|positive/i.test(said) ? 'up' : 'down';
  const tags = lessonTags(lesson);
  if (tags.includes('positive')) return 'up';
  if (tags.includes('negative')) return 'down';
  if (/^\s*SUCCESS\b/i.test(String(lesson.title || ''))) return 'up';
  if (/^\s*(?:MISTAKE|FAILURE)\b/i.test(String(lesson.title || ''))) return 'down';
  return String(lesson.category || '').toLowerCase() === 'learning' ? 'up' : 'down';
}

function lessonCommand(lesson) {
  const action = lesson.lastAction && typeof lesson.lastAction === 'object' ? lesson.lastAction : {};
  const meta = lesson.metadata && typeof lesson.metadata === 'object' ? lesson.metadata : {};
  const command = [action.command, meta.command, lesson.command].find((v) => typeof v === 'string' && v.trim());
  return command ? command.replace(/\s+/g, ' ').trim() : '';
}

// Cursor's review (30 Nov 2026): a lesson must say what it covers. Narrowest first: the exact command the
// thumb was about, the files it touched, the kind of work its tags name, or a general habit.
function lessonScope(lesson) {
  const command = lessonCommand(lesson);
  if (command) return `this command: ${command.length > 48 ? `${command.slice(0, 47)}…` : command}`;
  const action = lesson.lastAction && typeof lesson.lastAction === 'object' ? lesson.lastAction : {};
  const rich = lesson.richContext && typeof lesson.richContext === 'object' ? lesson.richContext : {};
  const files = [action.file, ...(Array.isArray(rich.filePaths) ? rich.filePaths : [])]
    .filter((f) => typeof f === 'string' && f.trim());
  if (files.length) return `files like ${[...new Set(files.map((f) => path.basename(f)))].slice(0, 2).join(', ')}`;
  const { specificTags } = require('./lesson-effect');
  const tags = [...new Set(specificTags(lesson.tags))].slice(0, 3);
  if (tags.length) return `${tags.join(', ')} work`;
  return 'general habit';
}

// One lesson per point: a near-copy of a lesson already picked is dropped, and so is a lesson that pulls the
// other way on the same point (a thumbs-up and a thumbs-down about the same command or wording). The higher
// ranked one wins: better topic match, then stronger emphasis, then the mistake that came up more often, then the newer one.
function conflictsWith(row, kept) {
  if (overlap(row.words, kept.words) >= 0.6) return true;
  if (row.signal === kept.signal) return false;
  return (row.command && row.command === kept.command) || overlap(row.words, kept.words) >= 0.35;
}

function selectPromptLessons(lessons, prompt, { limit = MAX_PROMPT_LESSONS } = {}) {
  const { isRawTranscriptFragment } = require('./lesson-hook-relevance');
  const terms = promptTerms(taskText(prompt));
  if (terms.length === 0) return [];
  const weights = termWeights(lessons, terms);
  const promptWords = taskText(prompt).split(/\s+/).filter(Boolean).length;
  const kept = [];
  const ranked = (Array.isArray(lessons) ? lessons : [])
    .filter((lesson) => lesson && !lesson.pruned && !lesson.demoted)
    .map((lesson, index) => ({ lesson, index, text: lessonText(lesson).replace(/\s+/g, ' '), score: 0 }))
    .filter((row) => row.text && !isRawTranscriptFragment(row.text))
    .map((row) => ({ ...row, score: scorePromptLesson(row.lesson, terms, weights, promptWords) }))
    .filter((row) => row.score > 0)
    .map((row) => ({
      ...row,
      strength: Number(row.lesson.strength) === 2 ? 2 : 1,
      seen: Math.max(1, Number(row.lesson.occurrences) || 1),
      signal: lessonSignal(row.lesson),
      command: lessonCommand(row.lesson),
      words: wordSet(row.text),
    }))
    .sort((a, b) => b.score - a.score || b.strength - a.strength || b.seen - a.seen || b.index - a.index);
  // Fewer, closer lessons: one that matches far less than the best match is a different task's lesson.
  const best = ranked.length ? ranked[0].score : 0;
  for (const row of ranked) {
    if (kept.length >= limit) break;
    if (row.score < best * RELATIVE_CUTOFF) continue;
    if (kept.some((k) => k.text === row.text || conflictsWith(row, k))) continue;
    kept.push(row);
  }
  return kept.map((row) => row.lesson);
}

function formatPromptReminder(lessons) {
  // Say which way each lesson points. A thumbs-up lesson printed bare reads like a warning, and Anthropic's memory
  // research (Nov 2026) found that memory built from failures alone gives a smaller gain than memory of what worked too.
  const lines = (lessons || []).map((lesson, index) => {
    const up = lessonSignal(lesson) === 'up';
    let text = lessonText(lesson).replace(/\s+/g, ' ').replace(/^(?:SUCCESS|MISTAKE|FAILURE|LESSON)\s*:\s*/i, '');
    if (text.length > MAX_LESSON_CHARS) text = `${text.slice(0, MAX_LESSON_CHARS - 1).trim()}…`;
    const seen = Math.max(1, Number(lesson.occurrences) || 1);
    const count = seen > 1 ? `; ${up ? 'worked' : 'came up'} ${seen} times` : '';
    const emphasis = Number(lesson.strength) === 2 ? '; double thumb' : '';
    // A thumbs-down lesson usually shows its fix (whatToChange / howToAvoid), which is advice to follow, not a thing
    // to avoid; only the bare mistake text gets "Avoid".
    const corrective = !up && Boolean(String(lesson.whatToChange || lesson.howToAvoid || '').trim());
    const label = up ? 'Keep doing' : (corrective ? 'Do instead' : 'Avoid');
    return `${index + 1}. ${label} [scope: ${lessonScope(lesson)}${count}${emphasis}] ${text}`;
  });
  if (lines.length === 0) return '';
  return ['<system-reminder>', 'ThumbGate lessons that match this task, from earlier thumbs-up (keep doing) and thumbs-down (do instead / avoid). Read before the first tool call:', ...lines, '</system-reminder>'].join('\n');
}

function holdoutRate(env = process.env) {
  const rate = Number.parseFloat(env.THUMBGATE_LESSON_HOLDOUT || '');
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return Math.min(rate, MAX_HOLDOUT);
}

// One arm per session: a lesson shown earlier in a session stays in its context, so a later prompt in the same
// session cannot be a clean no-lesson case. Without a session id the prompt decides, so a retried hook still
// lands in the same arm.
function isHeldOut({ sessionId = '', prompt = '' } = {}, rate = holdoutRate()) {
  if (!(rate > 0)) return false;
  const key = String(sessionId || '') ? `session:${sessionId}` : `prompt:${prompt}`;
  const digest = crypto.createHash('sha256').update(`holdout:${key}`).digest();
  return digest.readUInt32BE(0) / 0x100000000 < rate;
}

function doseArms(env = process.env) {
  const raw = String(env.THUMBGATE_LESSON_DOSE || '').trim().toLowerCase();
  if (!raw || ['0', 'off', 'false', 'no'].includes(raw)) return [];
  if (['on', 'true', 'yes'].includes(raw)) return DEFAULT_DOSES.slice();
  const doses = [...new Set(raw.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= MAX_DOSE))].sort((a, b) => a - b);
  return doses.length >= 2 ? doses : [];
}

// Hashed with its own prefix, so the dose is independent of the holdout arm.
function doseFor({ sessionId = '', prompt = '' } = {}, arms = doseArms()) {
  if (!Array.isArray(arms) || arms.length === 0) return 0;
  const key = String(sessionId || '') ? `session:${sessionId}` : `prompt:${prompt}`;
  const digest = crypto.createHash('sha256').update(`dose:${key}`).digest();
  return arms[digest.readUInt32BE(0) % arms.length];
}

// arm: 'shown' or 'held' when the row is part of a holdout experiment (only those rows are compared), else none.
// dose: lessons shown on this prompt when the dose experiment runs (0 for a held-back prompt), else null.
function logInjections(feedbackDir, lessons, { sessionId = '', prompt = '', surface = 'prompt', now = new Date(), heldOut = false, arm = '', dose = null } = {}) {
  if (!lessons.length) return [];
  fs.mkdirSync(feedbackDir, { recursive: true });
  const promptHash = crypto.createHash('sha256').update(String(prompt)).digest('hex').slice(0, 16);
  const rows = lessons.map((lesson, index) => ({
    injectedAt: now.toISOString(),
    surface,
    sessionId: String(sessionId || ''),
    promptHash,
    lessonId: String(lesson.id || ''),
    tags: lessonTags(lesson),
    // A few of the lesson's own words, so a later thumbs-down about the same thing counts as a repeat even when
    // neither carries a specific tag (lesson-effect.js).
    terms: (() => { try { return injectionTerms(lessonText(lesson)).slice(0, 16); } catch { return []; } })(),
    ...(heldOut ? { heldOut: true } : {}),
    ...(arm ? { holdoutArm: arm } : {}),
    ...(Number.isInteger(dose) ? { dose, rank: index + 1 } : {}),
  }));
  fs.appendFileSync(path.join(feedbackDir, INJECTION_LOG), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return rows;
}

function readPromptInput(env, stdinText) {
  let prompt = env.CLAUDE_USER_PROMPT || '';
  let sessionId = env.CLAUDE_SESSION_ID || '';
  let cwd = env.CLAUDE_PROJECT_DIR || process.cwd();
  if (stdinText) {
    try {
      const parsed = JSON.parse(stdinText);
      if (typeof parsed.prompt === 'string') prompt = parsed.prompt;
      sessionId = parsed.session_id || parsed.sessionId || sessionId;
      cwd = parsed.cwd || cwd;
    } catch { /* plain text prompts are fine */ }
  }
  return { prompt, sessionId, cwd };
}

function run({ prompt, sessionId, cwd }) {
  if (!String(prompt || '').trim()) return '';
  const { resolveFeedbackDir } = require('./feedback-paths');
  const { resolveLocalProject } = require('./project-identity');
  const feedbackDir = resolveFeedbackDir({ cwd, feedbackDir: process.env.THUMBGATE_FEEDBACK_DIR || undefined });
  const projectKey = resolveLocalProject(cwd).projectKey;
  const rows = require('./project-catalog').readProjectRows(feedbackDir, 'memory-log.jsonl', { projectKey });
  const rate = holdoutRate();
  const heldOut = isHeldOut({ sessionId, prompt }, rate);
  const dose = doseFor({ sessionId, prompt });
  const chosen = selectPromptLessons(rows, prompt, dose > 0 && !heldOut ? { limit: dose } : {});
  if (chosen.length === 0) return '';
  const logOpts = { sessionId, prompt, heldOut, arm: rate > 0 ? (heldOut ? 'held' : 'shown') : '', dose: dose > 0 ? (heldOut ? 0 : dose) : null };
  if (heldOut) { logInjections(feedbackDir, chosen, logOpts); return ''; }
  // The session's context budget (#5623) runs before the exposure log: a lesson it held back (already shown this
  // session, or over the cap) is not logged as shown now, so repeat-miss and holdout numbers count real exposures.
  const formatted = formatPromptReminder(chosen);
  const { text } = require('./context-budget').budgetText(formatted, { sessionId });
  const lines = formatted.split('\n');
  const shown = chosen.filter((_, i) => text.includes(lines[i + 2]));
  if (shown.length) logInjections(feedbackDir, shown, logOpts);
  return text;
}

if (require.main === module) {
  let stdinText = '';
  try { if (!process.stdin.isTTY) stdinText = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ }
  try {
    const out = run(readPromptInput(process.env, stdinText));
    if (out) process.stdout.write(`${out}\n`);
  } catch { /* a lesson lookup never blocks a prompt */ }
}

module.exports = { MAX_PROMPT_LESSONS, MAX_HOLDOUT, MAX_DOSE, DEFAULT_DOSES, INJECTION_LOG, holdoutRate, isHeldOut, doseArms, doseFor, promptTerms, taskText, termWeights, scorePromptLesson, selectPromptLessons, lessonSignal, lessonScope, formatPromptReminder, logInjections, readPromptInput, run };
