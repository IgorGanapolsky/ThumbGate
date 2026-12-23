'use strict';

// Lessons shown before a tool call must be about that call (Igor, 2 Dec 2026: "It just pasted the same three
// warnings before I wrote a text file, warnings about the status band and a Teams message to Jason. When
// everything gets a warning, I learn to skim them."). The recent-mistakes and recurring-rules blocks used to be
// pasted on every call whatever it did; now each line must share a file, command term or two meaningful words
// with the call (a read-only call needs the file or command term) (lesson-hook-relevance.lessonSharesAction), and all lesson blocks together show at most
// MAX_LESSONS_PER_CALL lines.

const MAX_LESSONS_PER_CALL = 1;

function actionContextOf(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return String(toolName || '');
  const parts = [toolName];
  for (const key of ['command', 'file_path', 'path', 'url', 'description', 'pattern', 'prompt']) {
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

const EXTERNAL_CHANNEL_LESSON = /\b(?:teams|microsoft\s+teams|slack|gmail|outlook|email|whatsapp|telegram|discord|imessage|sms|calendar\s+invite|tweet|bluesky|linkedin)\b/i;
const LOCAL_SHELL_UTIL = /^(?:chmod|chown|grep|rg|egrep|fgrep|ls|cat|head|tail|sed|awk|find|mkdir|touch|cp|mv|pwd|stat|wc|sort|uniq|cut|tr|echo|printf|which|env|date|uname|ps|df|du)\b/;

function isLocalShellUtilityCall(toolName, toolInput) {
  if (String(toolName || '') !== 'Bash') return false;
  const cmd = String((toolInput && toolInput.command) || '').trim();
  if (!cmd) return false;
  const first = cmd.replace(/^(?:env\s+\S+=\S+\s+)*/, '').trim();
  return LOCAL_SHELL_UTIL.test(first) && !EXTERNAL_CHANNEL_LESSON.test(cmd);
}

/** Does this lesson text (plus tags) fit the tool call? With no tool call, everything fits (old callers). */
function fitsAction(text, { toolName, toolInput, tags } = {}) {
  if (!toolName) return true;
  const lt = lessonType(text, tags);
  const ct = callType(toolName, toolInput);
  // A lesson typed to a specific action (send, push, vote, edit) ONLY fires on a call of that same type.
  // Previously `if (lt && ct && lt !== ct)` let send-rules leak onto untyped Bash calls like `chmod` (Finding 4).
  if (lt && lt !== ct) return false;
  // External messaging/SaaS lessons never belong on local shell utilities like chmod/grep/ls/cat.
  const body = `${text || ''} ${(Array.isArray(tags) ? tags : []).join(' ')}`;
  if (EXTERNAL_CHANNEL_LESSON.test(body) && isLocalShellUtilityCall(toolName, toolInput)) return false;
  const { lessonSharesAction } = require('./lesson-hook-relevance');
  return lessonSharesAction({ title: String(text || ''), tags: Array.isArray(tags) ? tags : [] }, {
    toolName,
    actionContext: actionContextOf(toolName, toolInput),
    // A read needs a shared file or command term: loose word overlap tied a thumbs-down to `cd /tmp` and `gh api`
    // reads (field report 2026-12-07), while a lesson that names the file being read still shows.
    termsOnly: isReadCall(toolName, toolInput),
  });
}

const BULLET = /^\s{2}[•-]\s/;
const MORE_HINT = /^\s*\(\+\d+ more: thumbgate lessons\)\s*$/;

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
      } else if (/^\s{4}/.test(line) || MORE_HINT.test(line)) {
        if (!dropping && kept > 0) out.push(line); // "→ advice", example, or "(+N more: thumbgate lessons)" under a kept bullet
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
