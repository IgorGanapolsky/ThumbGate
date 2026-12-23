'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_INJECTED_LESSONS = 1;
const MAX_INJECTED_CHARS = 300;
const MAX_INJECTED_TOKENS = 75;
const CHARS_PER_TOKEN = 4;

const TRANSCRIPT_PREFIXES = Object.freeze([
  '<task-notification>',
  '<pasted_content',
  // These two only quote the user's message back; they say nothing about what to do differently.
  'it ignored a prior instruction:',
  'follow the earlier instruction',
]);

const COMMAND_TERMS = new Set([
  'push', 'merge', 'curl', 'deploy', 'health', 'force', 'approve', 'admin', 'railway', 'trunk',
  'publish', 'rebase', 'reset', 'migrate', 'terraform', 'kubectl', 'destroy',
]);
const FOREIGN_REPO_TAGS = new Set(['dayglass', 'stockservice', 'psn', 'screenpipe']);

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / CHARS_PER_TOKEN);
}

function lessonDisplayText(lesson) {
  if (!lesson || typeof lesson !== 'object') return '';
  return String(lesson.whatToChange || lesson.howToAvoid || lesson.content || lesson.title || '').trim();
}

const PERSONAL_CONTACT = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b|(?:\+?1[ .-]?)?\(?\b\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/gi;

// A house number, up to three capitalised or ordinal words, then a street word. Case-sensitive so that
// ordinary sentences ("12 tests the same way") do not count.
const STREET_ADDRESS = /\b\d{2,6}\s+(?:[NSEW]{1,2}\.?\s+)?(?:(?:[A-Z][a-z']+|\d+(?:st|nd|rd|th))\s+){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Drive|Dr|Boulevard|Blvd|Lane|Ln|Court|Ct|Place|Pl|Circle|Cir|Terrace|Ter|Way|Parkway|Pkwy|Highway|Hwy)\b/g;

// Pasted blocks go with their contents; any other tag goes and its text stays.
function stripLessonMarkup(text) {
  return String(text || '')
    .replace(/<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content\b[^>]*>|$)/gi, ' ')
    .replace(/<\/?[a-z][\w-]*\b[^<>]*>?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// What of a lesson is fit to show on this call, or null.
function presentableLesson({ title, advice }, actionContext) {
  const [cleanTitle, cleanAdvice] = [title, advice].map((value) => (
    isRawTranscriptFragment(value) || isRawTranscriptFragment(stripLessonMarkup(value)) ? '' : stripLessonMarkup(value)
  ));
  const shown = `${cleanTitle} ${cleanAdvice}`;
  const context = String(actionContext || '').toLowerCase();
  const contacts = [...(shown.match(PERSONAL_CONTACT) || []), ...(shown.match(STREET_ADDRESS) || [])];
  if (contacts.some((contact) => !context.includes(contact.toLowerCase()))) return null;
  if (!cleanTitle) return cleanAdvice ? { title: cleanAdvice, advice: '' } : null;
  return { title: cleanTitle, advice: cleanAdvice };
}

function isRawTranscriptFragment(text) {
  const trimmed = String(text || '').trim().toLowerCase();
  if (!trimmed) return false;
  return TRANSCRIPT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

// Words that appear in almost any lesson or command, so sharing them says nothing about relevance.
const COMMON_WORDS = new Set(('about after agent always avoid bash been before check claude command content could does done edit file from have home http https instead into json just like make mistake more must never next only over read said should some than that their them then there these this thumbgate tool user users went were what when where which will with without work workspace write wrong would your').split(' '));

function significantWords(text) {
  return new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !/^\d+$/.test(w) && !COMMON_WORDS.has(w)));
}

function currentUsername() {
  try { return os.userInfo().username.toLowerCase(); } catch { return ''; }
}

/** Is the lesson about this call: a shared file or command term, recorded command overlap, or at least two shared words that mean something. */
function lessonSharesAction(lesson, { toolName, actionContext, termsOnly = false } = {}) {
  const blob = `${lesson.title || ''} ${lessonDisplayText(lesson)} ${(Array.isArray(lesson.tags) ? lesson.tags : []).join(' ')}`.toLowerCase();
  if (actionMatchTerms(toolName, actionContext).some((term) => blob.includes(term))) return true;
  if (termsOnly) return false; // loose word overlap is not enough
  const action = String(actionContext || '').split(String(toolName || '\u0000')).join(' ');
  if (commandOverlapBonus(lesson, action) > 0) return true;
  const words = significantWords(action);
  const user = currentUsername();
  if (user) words.delete(user);
  const inLesson = significantWords(blob);
  return [...words].filter((w) => inLesson.has(w)).length >= 2;
}

function lessonIdentity(lesson) {
  if (!lesson || typeof lesson !== 'object') return '';
  return String(lesson.id || lesson.memoryId || lesson.canonicalId || lessonDisplayText(lesson)).slice(0, 180);
}

function lessonBlob(lesson) {
  const tags = Array.isArray(lesson.tags) ? lesson.tags : [];
  const tools = [
    ...(lesson.metadata?.toolsUsed || []),
    ...(lesson.structuredRule?.metadata?.toolsUsed || []),
    lesson.tool,
    lesson.metadata?.tool,
  ];
  return `${lesson.title || ''} ${lessonDisplayText(lesson)} ${tags.join(' ')} ${tools.join(' ')}`.toLowerCase();
}

function declaredToolMatches(lesson, toolName) {
  const tool = String(toolName || '').trim().toLowerCase();
  if (!tool) return false;
  const listed = [
    ...(lesson.metadata?.toolsUsed || []),
    ...(lesson.structuredRule?.metadata?.toolsUsed || []),
    lesson.tool,
    lesson.metadata?.tool,
  ].map((item) => String(item || '').trim().toLowerCase());
  return listed.includes(tool);
}

function actionMatchTerms(toolName, actionContext) {
  const context = String(actionContext || '').toLowerCase();
  const terms = new Set();
  const paths = context.match(/(?:[\w.-]+\/)+[\w.-]+|[\w.-]+\.(?:js|ts|mjs|cjs|md|json|yml|yaml|sh|py|html)/gi) || [];
  for (const found of paths) {
    terms.add(found);
    const base = found.split('/').pop();
    if (base && base.length >= 4) terms.add(base);
    const stem = base.replace(/\.[a-z0-9]+$/, '');
    if (stem.length >= 5) terms.add(stem);
  }
  for (const word of context.split(/[^a-z0-9]+/)) {
    if (COMMAND_TERMS.has(word)) terms.add(word);
  }
  terms.delete(String(toolName || '').trim().toLowerCase());
  return [...terms];
}

function lessonInCallRepo(lesson, project) {
  const {
    isLessonRelevantForProject,
    inferProjectFromLesson,
    normalizeProjectName,
  } = require('./project-scope');
  if (isLessonRelevantForProject(lesson, project)) return true;
  const target = normalizeProjectName(String(project || ''));
  if (target !== 'thumbgate') return false;
  const tags = (Array.isArray(lesson.tags) ? lesson.tags : [])
    .map((tag) => String(tag || '').trim().toLowerCase());
  if (tags.some((tag) => FOREIGN_REPO_TAGS.has(tag) || (tag.startsWith('repo:') && !tag.endsWith(':thumbgate') && !tag.endsWith('thumbgate')))) {
    return false;
  }
  const inferred = inferProjectFromLesson(lesson);
  if (!inferred || inferred === 'global') return true;
  const normalized = normalizeProjectName(inferred);
  return normalized === 'thumbgate';
}

function commandOverlapBonus(lesson, actionContext) {
  const recorded = String(
    lesson?.lastAction?.command || lesson?.metadata?.command || lesson?.command || ''
  ).trim();
  if (!recorded) return 0;
  const user = currentUsername();
  const cmdWords = significantWords(recorded);
  if (user) cmdWords.delete(user);
  if (cmdWords.size === 0) return 0;
  const actionWords = significantWords(actionContext);
  if (user) actionWords.delete(user);
  let overlap = 0;
  for (const w of cmdWords) if (actionWords.has(w)) overlap += 1;
  return overlap >= 2 ? overlap * 2 : 0;
}

function lessonMatchScore(lesson, { toolName, actionContext } = {}) {
  const toolHit = declaredToolMatches(lesson, toolName);
  const terms = actionMatchTerms(toolName, actionContext);
  const blob = lessonBlob(lesson);
  const hitTerms = terms.filter((term) => blob.includes(term));
  const action = String(actionContext || '').split(String(toolName || '\u0000')).join(' ');
  const actionWords = significantWords(action);
  const user = currentUsername();
  if (user) actionWords.delete(user);
  const lessonWords = significantWords(blob);
  const sharedWords = [...actionWords].filter((w) => lessonWords.has(w)).length;
  const cmdBonus = commandOverlapBonus(lesson, action);
  // A matching tool name only breaks ties: on its own it would match every call of that tool.
  if (hitTerms.length === 0) {
    return (sharedWords >= 2 || cmdBonus > 0) ? sharedWords + cmdBonus + (toolHit ? 1 : 0) : 0;
  }
  let score = hitTerms.length * 3 + sharedWords + cmdBonus + (toolHit ? 1 : 0);
  const gitMutation = hitTerms.some((term) => ['push', 'merge', 'force', 'approve', 'admin'].includes(term));
  if (gitMutation && blob.includes('branch protection')) score += 5;
  if (hitTerms.includes('health') && (blob.includes('/health') || blob.includes('health curl'))) score += 5;
  return score;
}

function lessonEligibleForToolCall(lesson, options = {}) {
  const text = lessonDisplayText(lesson);
  if (!text || isRawTranscriptFragment(text)) return false;
  const cleaned = stripLessonMarkup(text);
  if (!cleaned || isRawTranscriptFragment(cleaned)) return false;
  const { isTranscriptShaped, inferProjectFromLesson } = require('./project-scope');
  if (isTranscriptShaped(lesson) || isTranscriptShaped(text)) return false;
  if (options.project) {
    if (!lessonInCallRepo(lesson, options.project)) return false;
  } else {
    const { normalizeProjectName } = require('./project-scope');
    const inferred = inferProjectFromLesson(lesson);
    if (inferred && inferred !== 'global' && normalizeProjectName(inferred) !== 'thumbgate') return false;
  }
  return true;
}

function lessonMatchesToolCall(lesson, options = {}) {
  return lessonEligibleForToolCall(lesson, options) && lessonMatchScore(lesson, options) > 0;
}

function seenStorePath(sessionId, dir) {
  const safe = String(sessionId || 'nosession').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'nosession';
  return path.join(dir || path.join(os.tmpdir(), 'thumbgate-lesson-inject'), `${safe}.json`);
}

function readSeen(storePath) {
  try {
    return JSON.parse(fs.readFileSync(storePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeSeen(storePath, seen) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
  const tmp = `${storePath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(seen), { mode: 0o600 });
  fs.renameSync(tmp, storePath);
}

const MAX_RECORDED_CALL_IDS = 200;

function hasCallInjectedLesson({ sessionId = '', toolUseId = '', seenDir, seenStorePath: explicitPath } = {}) {
  const callId = String(toolUseId || '').trim();
  if (!callId) return false;
  const storePath = explicitPath || (sessionId ? seenStorePath(sessionId, seenDir) : null);
  if (!storePath) return false;
  const seen = readSeen(storePath);
  return Boolean(seen && seen._calls && seen._calls[callId]);
}

function markLessonsSeen(lessons, { sessionId = '', toolUseId = '', seenDir, seenStorePath: explicitPath, now = Date.now() } = {}) {
  const storePath = explicitPath || (sessionId ? seenStorePath(sessionId, seenDir) : null);
  const callId = String(toolUseId || '').trim();
  const list = Array.isArray(lessons) ? lessons : [];
  if (!storePath || (list.length === 0 && !callId)) return;
  const next = { ...readSeen(storePath) };
  for (const lesson of list) {
    const id = lessonIdentity(lesson);
    if (id) next[id] = now;
  }
  if (callId) {
    const calls = next._calls && typeof next._calls === 'object' ? { ...next._calls } : {};
    calls[callId] = now;
    const keys = Object.keys(calls);
    if (keys.length > MAX_RECORDED_CALL_IDS) {
      keys.sort((a, b) => (calls[a] || 0) - (calls[b] || 0));
      for (const old of keys.slice(0, keys.length - MAX_RECORDED_CALL_IDS)) delete calls[old];
    }
    next._calls = calls;
  }
  try { writeSeen(storePath, next); } catch { /* remembering never blocks a call */ }
}

function resetSeenSession(sessionId, { seenDir, seenStorePath: explicitPath } = {}) {
  const storePath = explicitPath || (sessionId ? seenStorePath(sessionId, seenDir) : null);
  if (!storePath) return false;
  try {
    if (!fs.existsSync(storePath)) return false;
    fs.unlinkSync(storePath);
    return true;
  } catch {
    return false;
  }
}

function rankInjectableLessons(lessons, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const sessionId = options.sessionId || '';
  const storePath = options.seenStorePath || (sessionId ? seenStorePath(sessionId, options.seenDir) : null);
  const seen = storePath ? readSeen(storePath) : (options.seen || {});
  const maxLessons = Number.isInteger(options.maxLessons) && options.maxLessons >= 0 ? options.maxLessons : MAX_INJECTED_LESSONS;
  const ranked = (Array.isArray(lessons) ? lessons : [])
    .map((lesson, index) => ({ lesson, index, score: lessonEligibleForToolCall(lesson, options) ? lessonMatchScore(lesson, options) : 0 }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const allMatched = ranked.map((row) => row.lesson);
  const unseen = [];
  for (const row of ranked) {
    const id = lessonIdentity(row.lesson);
    if (id && seen[id]) continue; // once per session
    unseen.push(row.lesson);
  }
  const envCap = Number(process.env.THUMBGATE_MAX_INJECTION_BYTES);
  const defaultCap = Number.isFinite(envCap) && envCap > 0 ? Math.floor(envCap) : MAX_INJECTED_CHARS;
  const maxBytes = Number.isFinite(options.maxChars) && options.maxChars > 0 ? Math.floor(options.maxChars) : defaultCap;
  const selected = [];
  for (const lesson of unseen) {
    if (selected.length >= maxLessons) break;
    const trial = formatInjectableReminder([...selected, lesson], { maxLessons, maxChars: maxBytes });
    if (Buffer.byteLength(trial, 'utf8') > maxBytes && selected.length > 0) break;
    selected.push(lesson);
  }
  const selectedSet = new Set(selected);
  const remaining = unseen.filter((lesson) => !selectedSet.has(lesson));
  if (options.record !== false && storePath && selected.length > 0) {
    markLessonsSeen(selected, { seenStorePath: storePath, toolUseId: options.toolUseId, now });
  }
  return { selected, remaining, allMatched };
}

function selectInjectableLessons(lessons, options = {}) {
  return rankInjectableLessons(lessons, options).selected;
}

/** Partition lessons into unseen-selected (up to max) and unseen-remaining; marks only selected as seen when record !== false. */
function takeUnseenLessonsWithRemaining(lessons, { sessionId, seenDir, toolUseId = '', now = Date.now(), max = Infinity, record = true } = {}) {
  if (!Array.isArray(lessons) || lessons.length === 0) return { selected: [], remainingCount: 0 };
  if (!sessionId) {
    const selected = lessons.slice(0, max);
    return { selected, remainingCount: Math.max(0, lessons.length - selected.length) };
  }
  const storePath = seenStorePath(sessionId, seenDir);
  const seen = readSeen(storePath);
  const allUnseen = lessons.filter((l) => !seen[lessonIdentity(l)]);
  const selected = allUnseen.slice(0, max);
  const remainingCount = Math.max(0, allUnseen.length - selected.length);
  if (record !== false && selected.length) {
    markLessonsSeen(selected, { seenStorePath: storePath, toolUseId, now });
  }
  return { selected, remainingCount };
}

/** Lessons not yet shown in this session; marks the ones returned. Without a session id nothing is remembered. */
// `max` limits how many are returned; only those are marked seen, so a lesson cut by the per-call cap shows later.
function takeUnseenLessons(lessons, options = {}) {
  return takeUnseenLessonsWithRemaining(lessons, options).selected;
}

function truncateChars(text, roomBytes) {
  if (Buffer.byteLength(text, 'utf8') <= roomBytes) return text;
  if (roomBytes < 3) return '';
  const ellipsisBytes = 3; // UTF-8 byte length of '…'
  let out = '';
  let used = 0;
  for (const cp of Array.from(text)) {
    const b = Buffer.byteLength(cp, 'utf8');
    if (used + b > roomBytes - ellipsisBytes) break;
    out += cp;
    used += b;
  }
  return `${out.trimEnd()}…`;
}

function formatInjectableReminder(lessons, options = {}) {
  const envCap = Number(process.env.THUMBGATE_MAX_INJECTION_BYTES);
  const defaultMax = Number.isFinite(envCap) && envCap > 0 ? Math.floor(envCap) : MAX_INJECTED_CHARS;
  const maxBytes = Number.isFinite(options.maxChars) && options.maxChars > 0 ? Math.floor(options.maxChars) : defaultMax;
  const maxLessons = Number.isInteger(options.maxLessons) && options.maxLessons >= 0 ? options.maxLessons : MAX_INJECTED_LESSONS;
  const remainingCount = Number.isInteger(options.remainingCount) && options.remainingCount > 0 ? options.remainingCount : 0;
  const header = '<system-reminder>\nThumbGate prior lesson for this tool call:';
  const footer = '\n</system-reminder>';
  let moreLine = remainingCount > 0 ? `\n(+${remainingCount} more: thumbgate lessons)` : '';
  const baseBytes = (m) => Buffer.byteLength(header, 'utf8') + Buffer.byteLength(footer, 'utf8') + Buffer.byteLength(m, 'utf8');
  if (maxBytes - (baseBytes(moreLine) + 4) < 16) moreLine = '';
  const bodies = [];
  let usedBytes = baseBytes(moreLine);
  for (const lesson of (lessons || []).slice(0, maxLessons)) {
    const raw = lessonDisplayText(lesson);
    if (!raw || isRawTranscriptFragment(raw)) continue;
    let text = stripLessonMarkup(raw);
    if (!text || isRawTranscriptFragment(text)) continue;
    const prefix = `\n${bodies.length + 1}. `;
    const prefixBytes = Buffer.byteLength(prefix, 'utf8');
    const room = maxBytes - usedBytes - prefixBytes;
    if (room < 16) break;
    text = truncateChars(text, room);
    if (!text) break;
    const line = `${prefix}${text}`;
    bodies.push(line);
    usedBytes += Buffer.byteLength(line, 'utf8');
  }
  if (bodies.length === 0) return '';
  return `${header}${bodies.join('')}${moreLine}${footer}`;
}

module.exports = {
  MAX_INJECTED_LESSONS,
  MAX_INJECTED_CHARS,
  MAX_INJECTED_TOKENS,
  estimateTokens,
  isRawTranscriptFragment,
  presentableLesson,
  stripLessonMarkup,
  lessonDisplayText,
  lessonMatchScore,
  lessonMatchesToolCall,
  lessonSharesAction,
  hasCallInjectedLesson,
  markLessonsSeen,
  resetSeenSession,
  takeUnseenLessons,
  takeUnseenLessonsWithRemaining,
  actionMatchTerms,
  rankInjectableLessons,
  selectInjectableLessons,
  formatInjectableReminder,
  seenStorePath,
};
