'use strict';

// Lessons shown before a tool call must be about that call (Igor, 2 Dec 2026: "It just pasted the same three
// warnings before I wrote a text file, warnings about the status band and a Teams message to Jason. When
// everything gets a warning, I learn to skim them."). The recent-mistakes and recurring-rules blocks used to be
// pasted on every call whatever it did; now each line must share a file, command term or two meaningful words
// with the call (a read-only call needs the file or command term) (lesson-hook-relevance.lessonSharesAction), and all lesson blocks together show at most
// MAX_LESSONS_PER_CALL lines.

const MAX_LESSONS_PER_CALL = 2;

function actionContextOf(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return String(toolName || '');
  const parts = [toolName];
  for (const key of ['command', 'file_path', 'path', 'url', 'description', 'pattern', 'prompt', 'channel', 'to', 'text', 'message', 'body']) {
    if (toolInput[key] != null) parts.push(String(toolInput[key]).slice(0, 400));
  }
  for (const key of ['content', 'new_string']) {
    if (toolInput[key] != null) parts.push(String(toolInput[key]).slice(0, 600));
  }
  return parts.filter(Boolean).join(' ');
}

function isReadCall(toolName, toolInput) {
  try { return require('./send-gate').isReadOnlyCall(toolName, toolInput || {}); } catch { return false; }
}

// Action type first (field report 2026-12-09): a lesson about a send, a PR vote, a push or a file edit shows only
// before a call of that type, and nothing about a send shows before a read. A lesson with no clear type, or a call
// with no known type, falls through to the word-overlap rule below.
const PUSH_WORDS = /\b(?:git\s+push|force[- ]?push|pushed|pushing)\b/i;
const VOTE_WORDS = /\b(?:approv(?:e|ed|al|ing)|merge[dg]?|merging|gh\s+pr\s+merge)\b/i;
const EDIT_WORDS = /\b(?:overwr(?:ote|ite)|writ(?:e|ing)\s+(?:a\s+)?file|edit(?:ed|ing)?\s+(?:the\s+|a\s+)?(?:files?|code|config|source))\b/i;

function callType(toolName, toolInput) {
  try {
    const sg = require('./send-gate');
    if (sg.isOutboundCall(toolName, toolInput || {})) return 'send';
    const command = toolInput && typeof toolInput.command === 'string' ? toolInput.command : '';
    if (/\bgit\s+push\b/.test(command)) return 'push';
    if (/\bgh\s+pr\s+(?:merge|review\b.*--approve)/.test(command)) return 'vote';
    if (/^(?:Edit|Write|MultiEdit|NotebookEdit)$/.test(String(toolName || ''))) return 'edit';
    if (sg.isReadOnlyCall(toolName, toolInput || {})) return 'read';
  } catch { /* unknown */ }
  return null;
}

/** The one action type a lesson is clearly about, or null when it names none or several. */
function lessonType(text, tags) {
  const body = `${text || ''} ${(Array.isArray(tags) ? tags : []).join(' ')}`;
  const found = [];
  try { if (require('./send-gate').isAboutSend(body)) found.push('send'); } catch { /* none */ }
  if (PUSH_WORDS.test(body)) found.push('push');
  if (VOTE_WORDS.test(body)) found.push('vote');
  if (EDIT_WORDS.test(body)) found.push('edit');
  return found.length === 1 ? found[0] : null;
}

// Platform/domain terms that bind a lesson to calls touching that same surface (19 Dec 2026 field report:
// Teams-send rules fired on `chmod`, "edit the dev-mods copy" fired on a settings read, and Cursor rules fired on `grep`).
const SCOPED_DOMAINS = Object.freeze([
  { id: 'teams', lesson: /\b(?:ms\s+teams|microsoft\s+teams|teams\s+(?:chat|send|message|channel|reply|dm|post))\b/i, call: /\bteams\b/i },
  { id: 'slack', lesson: /\bslack\s+(?:send|message|channel|post|dm|thread|reply)\b/i, call: /\bslack\b/i },
  { id: 'outlook', lesson: /\b(?:outlook|gmail)\s+(?:send|email|mail|draft|reply)\b/i, call: /\b(?:outlook|gmail|mail|email)\b/i },
  { id: 'cursor', lesson: /\bcursor\b/i, call: /\bcursor\b|\.cursor\b/i },
  { id: 'dev-mods', lesson: /\bdev-mods\b/i, call: /\bdev-mods\b/i },
  { id: 'whatsapp', lesson: /\bwhatsapp\b/i, call: /\bwhatsapp\b/i },
  { id: 'todoist', lesson: /\btodoist\b/i, call: /\btodoist\b/i },
  { id: 'jira', lesson: /\bjira\b/i, call: /\bjira\b/i },
  { id: 'confluence', lesson: /\bconfluence\b/i, call: /\bconfluence\b/i },
  { id: 'stripe', lesson: /\bstripe\b/i, call: /\bstripe\b/i },
  { id: 'railway', lesson: /\brailway\b/i, call: /\brailway\b/i },
]);

function domainMismatch(text, tags, actionContext) {
  const body = `${text || ''} ${(Array.isArray(tags) ? tags : []).join(' ')}`;
  const ctx = String(actionContext || '');
  for (const d of SCOPED_DOMAINS) {
    if (d.lesson.test(body) && !d.call.test(ctx)) return true;
  }
  return false;
}

/** Does this lesson text (plus tags) fit the tool call? With no tool call, everything fits (old callers). */
function fitsAction(text, { toolName, toolInput, tags } = {}) {
  if (!toolName) return true;
  const actionContext = actionContextOf(toolName, toolInput);
  if (domainMismatch(text, tags, actionContext)) return false;
  const lt = lessonType(text, tags);
  const ct = callType(toolName, toolInput);
  // A lesson bound to a specific high-level action (send, push, vote) only fits a call of that same type —
  // even when callType returns null for an unrelated Bash command like `chmod` or `grep`.
  if ((lt === 'send' || lt === 'push' || lt === 'vote') && ct !== lt) return false;
  if (lt === 'edit' && ct && ct !== 'edit') return false;
  if (lt && ct && lt !== ct) return false;
  const { lessonSharesAction } = require('./lesson-hook-relevance');
  return lessonSharesAction({ title: String(text || ''), tags: Array.isArray(tags) ? tags : [] }, {
    toolName,
    actionContext,
    // A read needs a shared file or command term: loose word overlap tied a thumbs-down to `cd /tmp` and `gh api`
    // reads (field report 2026-12-07), while a lesson that names the file being read still shows.
    termsOnly: isReadCall(toolName, toolInput),
  });
}

const BULLET = /^\s{2}[•-]\s/;

/** Lesson lines in a context block. */
function countLessons(block) {
  return String(block || '').split('\n').filter((line) => BULLET.test(line)).length;
}

/**
 * Keep at most `max` lesson lines across the blocks, in order (the call-matched block first), dropping a
 * block's header when none of its lines survive. Non-lesson text passes unchanged.
 */
function capLessonBlocks(blocks, max = MAX_LESSONS_PER_CALL) {
  let left = max;
  return blocks.map((block) => {
    if (!block || typeof block !== 'string') return block;
    const out = [];
    let header = null;
    let kept = 0;
    let dropping = false;
    for (const line of block.split('\n')) {
      if (BULLET.test(line)) {
        dropping = left <= 0;
        if (!dropping) { if (header !== null && !out.includes(header)) out.push(header); out.push(line); left -= 1; kept += 1; }
      } else if (/^\s{4}/.test(line)) {
        if (!dropping) out.push(line); // the "→ advice" line under a kept bullet
      } else if (!line.trim()) {
        header = null;
      } else {
        header = line;
        dropping = false;
      }
    }
    if (!kept) return countLessons(block) ? null : block;
    return out.join('\n');
  });
}

// One concrete example per lesson (after Hochlehnert, Wiedemer et al., "Video models are in-context learners",
// arXiv 2611.40122, Google DeepMind, Nov 2026). Their 0-shot prompts stated the rule in full text and the model
// still failed; a single example cut the error in 31 of 32 prompt formats, and an example of the output alone
// helped nearly as much as an input-output pair. Lessons shown before a tool call were the 0-shot case: a rule
// sentence, never the action that earned the thumbs-down. When the lesson recorded that action (lastAction,
// captured bounded and secret-redacted), this adds it as one indented line under the lesson, next to the fix.

const MAX_EXAMPLE_CHARS = 100;

function lessonAction(lesson) {
  const action = lesson && lesson.lastAction && typeof lesson.lastAction === 'object' ? lesson.lastAction : null;
  if (!action) return '';
  const raw = [action.command, action.input, action.file].find((v) => typeof v === 'string' && v.trim());
  return raw ? raw.replace(/\s+/g, ' ').trim() : '';
}

/**
 * The indented example line for a mistake lesson, or '' when it recorded no action. Same privacy rule as the
 * lesson text (lesson-hook-relevance.presentableLesson): an email, phone number or street address that is not
 * already in the current call is never shown, and neither is an action holding markup or a pasted transcript.
 */
function exampleLine(lesson, actionContext) {
  let text = lessonAction(lesson);
  if (!text) return '';
  const { presentableLesson, stripLessonMarkup } = require('./lesson-hook-relevance');
  // The privacy and transcript checks look at markup-stripped text, so an action holding markup (pasted content,
  // tags, attributes) could hide a contact from them. Show only actions with nothing to strip.
  if (stripLessonMarkup(text) !== text) return '';
  if (!presentableLesson({ title: text, advice: '' }, actionContext)) return '';
  if (text.length > MAX_EXAMPLE_CHARS) text = `${text.slice(0, MAX_EXAMPLE_CHARS - 1)}…`;
  return `\n    ✗ thumbed down: \`${text.replace(/`/g, "'")}\``;
}

module.exports = {
  MAX_LESSONS_PER_CALL, callType, lessonType, actionContextOf, fitsAction, countLessons, capLessonBlocks, MAX_EXAMPLE_CHARS, lessonAction, exampleLine,
};
