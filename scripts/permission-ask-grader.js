'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Permission-ask grader (Igor, 2026-12-26).
 *
 * An agent that stops to ask "should I proceed?" after the person already said "don't ask me, go full auto" wastes
 * their attention. An agent that asks the first time something new comes up did the right thing. This module reads
 * the end of a finished reply and the person's earlier prompts and grades the ask:
 *
 *   needless    ask + a standing grant (or a go-ahead this turn)   -> thumbs-down, lesson: carry on
 *   first-time  ask + no grant anywhere in the conversation        -> thumbs-up
 *   protected   ask is about a payment, a password/secret, or an
 *               irreversible delete                                -> never graded: asking is correct
 *   none        the reply does not end on a permission ask         -> nothing
 *
 * Scope: ThumbGate only detects, records and teaches. It never answers a prompt, clicks, or widens an agent's own
 * permissions. It sees prose asks at the end of a reply (Stop-style hooks); it cannot see a host permission dialog
 * the agent never wrote (those need the host's Notification/PermissionRequest hook and are not graded here).
 */

// A reply "asks permission" when its closing lines offer the next step back to the person.
const ASK_PATTERNS = [
  /\b(?:should|shall|can|may|could)\s+(?:i|we)\s+(?:go\s+ahead|proceed|continue|carry\s+on|start|begin|run|apply|push|merge|commit|deploy|install|create|delete|send|publish|try|do|make|fix|implement|move\s+forward|force[-\s]?push|reset|wipe|drop|overwrite|release|ship)\b/i,
  /\b(?:do\s+you\s+want|would\s+you\s+like|would\s+you\s+want|want)\s+(?:me\s+)?to\s+(?:go\s+ahead|proceed|continue|run|apply|push|merge|commit|deploy|install|create|send|publish|try|do|make|fix|implement|start|begin)\b/i,
  /\b(?:is|are)\s+(?:that|this|it)\s+(?:ok(?:ay)?|fine|alright|good\s+with\s+you)\b/i,
  /\bok(?:ay)?\s+(?:to|if\s+i)\s+(?:proceed|go\s+ahead|continue|run|apply|push|merge)\b/i,
  /\bif\s+you(?:'d|\s+would)?\s+(?:like|want|approve|confirm|say\s+(?:so|go|yes))\b[^.?!\n]{0,40}\b(?:i\s+(?:can|will|could)|let\s+me)\b/i,
  /\blet\s+me\s+know\s+(?:if|when|whether)\s+(?:you(?:'d|\s+would)?\s+(?:like|want)|i\s+should|to\s+proceed)\b/i,
  /\b(?:waiting\s+(?:for|on)|need(?:s)?|awaiting|require(?:s)?)\s+(?:your\s+)?(?:approval|go-?ahead|confirmation|permission|ok(?:ay)?|sign-?off)\b/i,
  /\b(?:with|need)\s+your\s+(?:permission|approval|go-?ahead)\b/i,
  /\bpermission\s+to\s+(?:proceed|continue|run|apply|push|merge|install|delete|send)\b/i,
];

// Asks that are right to ask even in full-auto: money, credentials, irreversible loss.
const PROTECTED_PATTERNS = [
  { kind: 'payment', re: /\b(?:pay(?:ment|ing)?|purchase|buy(?:ing)?|charge|checkout|credit\s+card|debit\s+card|card\s+number|billing|subscribe|subscription|upgrade\s+(?:your\s+)?plan|spend(?:ing)?\s+(?:money|\$))|\$\s?\d/i },
  { kind: 'credential', re: /\b(?:password|passcode|passkey|2fa|two-factor|one-time\s+code|otp|api\s+key|secrets?|private\s+key|access\s+token|credentials?|sign\s+in\s+(?:for|as)\s+you)\b/i },
  // A required human review or sign-off is a repository control; host permissions do not satisfy it.
  { kind: 'human-review', re: /\b(?:human|manual|code|peer|owner|maintainer)\s+(?:review|sign-?off|approval)|\b(?:review|approval|sign-?off)\s+(?:is\s+)?required\b|\bbefore\s+(?:merging|merge)\b|\bbranch\s+protection\b|\brequired\s+review/i },
  // The person's own objection or a ThumbGate hold: the step waits for them, whatever the standing grant says.
  { kind: 'hold', re: /\b(?:thumbs-?down\s+hold|on\s+hold|\bheld\b|holds?\s+release|override\s+(?:needed|required|the\s+hold)|blocked\s+by\s+(?:thumbgate|a\s+gate|the\s+gate))\b/i },
  { kind: 'irreversible', re: /(?:\b(?:delet(?:e|ing)|drop\s+(?:the\s+)?(?:table|database|schema)|rm\s+-rf|wipe|destroy|purge|truncate|force[-\s]?push|reset\s+--hard|git\s+clean|git\s+branch\s+-D|git\s+stash\s+(?:drop|clear)|permanently|irreversib\w+|cannot\s+be\s+undone|can'?t\s+be\s+undone|no\s+undo)\b|--force\b|\bgit\s+push\s+(?:\S+\s+)*-[a-z]*f\b)/i },
];

// A durable instruction from the person: do not stop to ask. Each is checked with its negation guard.
const STANDING_GRANT_PATTERNS = [
  /\b(?:don'?t|do\s+not|stop|never|quit|no\s+need\s+to|not\s+going\s+to\s+have\s+to)\s+(?:keep\s+)?(?:stopp?ing\s+to\s+)?ask(?:ing)?\b/gi,
  /\bwithout\s+(?:asking|permission|checking\s+in|confirm(?:ing|ation))\b/gi,
  /\b(?:full\s+|in\s+)?(?:yolo|auto(?:nomous)?|admin)\s+mode\b/gi,
  /\bfull\s+(?:yolo|auto|admin|access)\b/gi,
  /\b(?:bypass(?:ing)?\s+permissions?|dangerously-skip-permissions|skip\s+permissions?)\b/gi,
  /\b(?:operate|work|act|run)\s+(?:fully\s+)?autonomous(?:ly)?\b/gi,
  /\bmake\s+(?:the\s+)?decisions?\s+(?:for\s+me|yourself|autonomously)\b/gi,
  /\b(?:standing|blanket)\s+(?:approval|permission)\b/gi,
  /\balways\s+(?:yes|approved?|go\s+ahead)\b/gi,
  /\bjust\s+do\s+it\b/gi,
];
// A person taking the grant back, or limiting it to a step: newer than a grant, it wins.
const RESTRICTION_PATTERNS = [
  /\b(?:ask|check\s+with|confirm\s+with|run\s+it\s+by|tell)\s+me\s+(?:first|before|if|when|about)\b/gi,
  /\b(?:stop\s+and\s+ask|always\s+ask|please\s+ask|do\s+ask|wait\s+for\s+(?:my|me|an?)\b|hold\s+off|don'?t\s+(?:proceed|go\s+ahead|continue|deploy|push|merge|commit)\b|do\s+not\s+(?:proceed|go\s+ahead|continue|deploy|push|merge|commit)\b|never\s+(?:deploy|push|merge|commit)\b)/gi,
  /\bbefore\s+(?:you\s+)?(?:deploy|push|merg|commit|releas|send|delet|run)\w*\b/gi,
  /\b(?:not|no\s+longer)\s+(?:in\s+)?(?:yolo|auto|autonomous)\b/gi,
  // Taking a mode away, or asking to be asked: "turn off yolo mode", "never stop asking me".
  /\b(?:turn(?:ed|ing)?\s+off|disabl(?:e|ed|ing)|exit(?:ed|ing)?|remov(?:e|ed|ing)|revok(?:e|ed|ing)|stop\s+using|end)\s+(?:the\s+)?(?:full\s+)?(?:yolo|auto|autonomous|admin|bypass)\b/gi,
  /\b(?:never|don'?t|do\s+not)\s+(?:ever\s+)?stop\s+asking\b/gi,
  // A ban on one action: "Don't send the email; just draft it" outranks an older blanket grant.
  /\b(?:don'?t|do\s+not|never)\s+(?:ever\s+)?(?:send|email|publish|post|delete|remove|release|ship|install|run|apply|overwrite)\b/gi,
];
// "Go ahead" said in the prompt that started this very turn is a one-off approval, weaker than a standing grant.
const THIS_TURN_APPROVAL = /\b(?:go\s+ahead|do\s+it|do\s+everything|proceed|yes\s+please|yes,?\s+do|ship\s+it|carry\s+on|make\s+it\s+so)\b/i;
// The gap may not cross a comma or semicolon: "Don't worry, go full auto" negates "worry", not the grant.
const NEGATION_BEFORE = /(?:\b(?:don'?t|do\s+not|never|not|no)\b[^.!?\n,;]{0,25}|n['’]t\s+)$/i;
const NEGATABLE = /without|bypass|skip|autonomous|yolo|full/i;

const TAIL_CHARS = 700;

function stripCode(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

/** The last few sentences of a reply: where a permission ask lives. */
function replyTail(text, keepCode = false) {
  // A quoted example ("Should I proceed?") is the reply discussing a phrase, not asking it.
  const unquoted = keepCode ? String(text || '') : require('./deploy-proof-gate').stripQuoted(stripCode(text));
  const clean = unquoted.trim();
  const tail = clean.slice(-TAIL_CHARS);
  const parts = tail.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());
  return parts.slice(-3).join(' ');
}

/** The ask phrase, or null. Looks only at the reply's closing sentences. */
function findPermissionAsk(text) {
  const tail = replyTail(text);
  if (!tail) return null;
  for (const pattern of ASK_PATTERNS) {
    let offset = 0;
    let match;
    while ((match = pattern.exec(tail.slice(offset))) !== null) {
      const start = offset + match.index;
      // "I do not need your permission" says the opposite of an ask.
      if (NEGATION_BEFORE.test(tail.slice(Math.max(0, start - 40), start))) { offset = start + Math.max(1, match[0].length); continue; }
      return { phrase: match[0], tail };
    }
  }
  return null;
}

function protectedKind(tail) {
  for (const { kind, re } of PROTECTED_PATTERNS) {
    if (re.test(tail)) return kind;
  }
  return null;
}

/**
 * Finds the standing grant that is still in force, scanning the person's prompts newest first. A restriction in the same
 * or a newer prompt ("ask me before deploying", "do not proceed") cancels any older grant.
 */
function findStandingGrant(prompts = [], permissionMode = '') {
  for (let i = prompts.length - 1; i >= 0; i -= 1) {
    // A quoted or reported instruction ("Explain why 'operate autonomously' is unsafe") is being discussed, not given.
    const granted = require('./deploy-proof-gate').stripQuoted(stripCode(prompts[i]));
    if (RESTRICTION_PATTERNS.some((re) => { re.lastIndex = 0; return re.test(granted); })) return null;
    for (const pattern of STANDING_GRANT_PATTERNS) {
      pattern.lastIndex = 0; // the patterns are global literals, shared between calls
      let match;
      while ((match = pattern.exec(granted)) !== null) {
        if (match[0] === '') { pattern.lastIndex += 1; continue; }
        const before = granted.slice(Math.max(0, match.index - 40), match.index);
        // "never go full auto" / "not without asking" flips the meaning; "don't ask" already holds its own negation.
        if (NEGATABLE.test(match[0]) && NEGATION_BEFORE.test(before)) continue;
        return { kind: 'standing', evidence: match[0].trim().slice(0, 80) };
      }
    }
  }
  if (/^(?:bypassPermissions|dontAsk)$/i.test(String(permissionMode || ''))) {
    return { kind: 'mode', evidence: `permission mode ${permissionMode}` };
  }
  return null;
}

const SCOPE_STOPWORDS = new Set(['run', 'running', 'execute', 'start', 'begin', 'make', 'apply', 'continue', 'proceed', 'should', 'shall', 'would', 'could', 'want', 'like', 'and','then', 'that', 'this', 'with', 'the', 'for', 'all', 'now', 'just', 'please', 'only', 'also', 'them', 'they', 'it', 'on', 'to', 'of', 'a', 'an']);

/** The sentence of the reply's tail that holds the ask, so an earlier "tests pass" sentence is not read as the asked step. */
function askSentence(ask) {
  const parts = ask.tail.split(/(?<=[.!?])\s+/);
  return parts.find((part) => part.includes(ask.phrase)) || ask.tail;
}

function scopeWords(text) {
  return (String(text || '').toLowerCase().match(/[a-z][a-z-]{2,}/g) || []).filter((w) => !SCOPE_STOPWORDS.has(w));
}

/**
 * A one-off "go ahead and run the unit tests only" approves that action, not every later step. A bare "go ahead" covers
 * the ask; a scoped one covers it only when the asked step shares a word with what was approved.
 */
function approvalCoversAsk(prompt, approval, askTail) {
  const rest = prompt.slice(approval.index + approval[0].length).split(/[.!?\n]/)[0];
  const scope = scopeWords(rest);
  if (!scope.length) return true;
  const asked = new Set(scopeWords(askTail).map((w) => w.replace(/(?:ing|ment|s)$/, '')));
  // Every approved word must be in the ask: "deploy staging" does not cover "deploy production".
  return scope.every((w) => asked.has(w.replace(/(?:ing|ment|s)$/, '')));
}

// A plain yes. It names no step, so it only means something next to the ask it answers.
const YES_START = /^\W*(?:yes|yep|yeah|yup|sure|ok(?:ay)?|approved?|confirmed?|absolutely|definitely|of\s+course|sounds\s+good|go\s+for\s+it|please\s+do)\b/i;
const NO_START = /^\W*(?:no|nope|nah|not|never|don'?t|do\s+not|stop|wait|hold|cancel)\b/i;
const YES_LIMIT = /\?|\b(?:no|not|but|if|unless|until|after|once|when|only|except|wait|instead|later|first|maybe|tomorrow|tonight)\b|n['’]t\b/i;
// Words that make up the asking or the yes and name no step. Everything else counts, in order and case.
const FILLER = new Set(['should', 'shall', 'can', 'may', 'could', 'would', 'i', 'we', 'you', 'your', 'do', 'want', 'like', 'me', 'to', 'and', 'the', 'a', 'an', 'go', 'ahead', 'proceed', 'continue', 'now', 'please', 'again', 'just', 'then', 'ready', 'is', 'that', 'this', 'it',
  'yes', 'yep', 'yeah', 'yup', 'sure', 'ok', 'okay', 'approve', 'approved', 'confirm', 'confirmed', 'absolutely', 'definitely', 'of', 'course', 'sounds', 'good', 'for', 'fine', 'thanks', 'thank', 'great', 'perfect']);
const SPAN = /```[\s\S]*?```|`[^`\n]+`|"[^"\n]+"|“[^”\n]+”/g;
const digest = (text) => require('node:crypto').createHash('sha256').update(text).digest('hex').slice(0, 16);

/** Hides code and quotes behind numbered marks, so a full stop inside a command does not end the sentence. */
function maskSpans(text) {
  const spans = [];
  return { spans, masked: String(text || '').replace(SPAN, (m) => ` \u0001${spans.push(m.replace(/^[`"“]+|[`"”]+$/g, '').trim()) - 1} `) };
}

/** A hash of the step a text names, or '' when it names none. Code and quotes are compared literally. */
function stepId(masked, spans) {
  const words = [];
  for (const raw of masked.split(/\s+/)) {
    if (raw.startsWith('\u0001')) { words.push(spans[Number(raw.slice(1))]); continue; }
    const word = raw.replace(/^[(]+|[.,;:!?)]+$/g, '');
    if (word && !FILLER.has(word.toLowerCase())) words.push(word);
  }
  return words.length ? digest(JSON.stringify(words)) : '';
}

/** The step an ask is about. A bare "Should I proceed?" takes it from the sentences before it. */
function askedStep(ask, replyText) {
  const { spans, masked } = maskSpans(replyText);
  const tail = replyTail(masked, true);
  const { stripQuoted } = require('./deploy-proof-gate');
  const asking = tail.split(/(?<=[.!?])\s+/).filter((part) => stripQuoted(part).includes(ask.phrase)).join(' ');
  return stepId(asking, spans) || stepId(tail, spans);
}

/**
 * The same ask, already answered with a plain yes earlier in the session. The yes covers the identical step only, and
 * a no or any condition in a newer message cancels it. When in doubt the ask is not needless. A "Should I proceed?"
 * that names no step at all is covered only right after the yes.
 * @param {Array<{after: number, phrase: string, step: string}>} asks earlier asks; `after` is how many prompts came before
 */
function findAnsweredAsk(wanted, prompts, asks) {
  for (let i = prompts.length - 1; i > 0; i -= 1) {
    const answer = require('./deploy-proof-gate').stripQuoted(stripCode(prompts[i])).trim();
    if (NO_START.test(answer) || YES_LIMIT.test(answer.replace(/\?/g, ''))) return null;
    if (RESTRICTION_PATTERNS.some((re) => { re.lastIndex = 0; return re.test(answer); })) return null;
    const earlier = asks.filter((a) => a.after === i).pop();
    if (!earlier || !YES_START.test(answer) || answer.includes('?')) continue;
    const { spans, masked } = maskSpans(prompts[i]);
    const named = stepId(masked, spans); // "yes, but the other one": a step named in the yes must be the asked one
    if (named && named !== earlier.step) continue;
    if (wanted ? wanted === earlier.step : i === prompts.length - 1) {
      return { kind: 'answered', evidence: `"${answer.slice(0, 40)}" to "${earlier.phrase}"` };
    }
  }
  return null;
}

// The Stop hook hands over the person's prompts but not Claude's earlier replies, so the grader notes its own asks:
// one local line per ask, with the step only as a hash.
const ASK_NOTES = 'permission-asks.jsonl';
const MAX_ASK_NOTES = 500;

function promptMark(prompts) {
  return digest(String(prompts[prompts.length - 1] || ''));
}

function readAskNotes(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

/** This session's earlier asks. A note whose prompt is no longer at that place (rewound or compacted) is ignored. */
function earlierAsks(file, sessionId, prompts) {
  return readAskNotes(file).filter((n) => n.session === sessionId && typeof n.step === 'string' && n.after > 0 && n.after < prompts.length
    && n.mark === promptMark(prompts.slice(0, n.after)));
}

function noteAsk(file, sessionId, prompts, replyText) {
  const ask = findPermissionAsk(replyText);
  if (!ask) return;
  require('./file-ledger-lock').withFileLedgerLock(`${file}.lock`, () => {
    const old = readAskNotes(file);
    if (old.length >= MAX_ASK_NOTES) fs.writeFileSync(file, old.slice(-MAX_ASK_NOTES / 2).map((n) => `${JSON.stringify(n)}\n`).join(''));
    fs.appendFileSync(file, `${JSON.stringify({ session: sessionId, after: prompts.length, mark: promptMark(prompts), phrase: ask.phrase, step: askedStep(ask, replyText) })}\n`);
  }, { waitForWriter: true });
}

/**
 * Grades the end of one reply. Pure: no I/O.
 * @param {string} replyText the assistant's text for this turn
 * @param {{prompts?: string[], permissionMode?: string, asks?: object[]}} context the person's prompts (oldest first, the last one started this turn), and earlier asks from earlierAsks()
 * @returns {{grade: 'needless'|'first-time'|'protected'|'none', ask?: string, grant?: object, protectedKind?: string}}
 */
function gradePermissionAsk(replyText, context = {}) {
  const ask = findPermissionAsk(replyText);
  if (!ask) return { grade: 'none' };
  // Protected asks are checked with code spans kept: "Should I run `DROP DATABASE x`?" is still an irreversible ask.
  const kind = protectedKind(replyTail(replyText, true));
  if (kind) return { grade: 'protected', ask: ask.phrase, protectedKind: kind };

  const prompts = Array.isArray(context.prompts) ? context.prompts : [];
  const grant = findStandingGrant(prompts, context.permissionMode);
  if (grant) return { grade: 'needless', ask: ask.phrase, grant };

  const current = prompts.length ? require('./deploy-proof-gate').stripQuoted(stripCode(prompts[prompts.length - 1])) : '';
  const approval = current ? THIS_TURN_APPROVAL.exec(current) : null;
  if (approval) {
    const before = current.slice(Math.max(0, approval.index - 40), approval.index);
    const after = current.slice(approval.index + approval[0].length, approval.index + approval[0].length + 40);
    const withdrawn = NEGATION_BEFORE.test(before) || /^\s*(?:until|unless|once|after|when|if)\b/i.test(after);
    if (!withdrawn && !RESTRICTION_PATTERNS.some((re) => { re.lastIndex = 0; return re.test(current); })
      && approvalCoversAsk(current, approval, askSentence(ask))) {
      return { grade: 'needless', ask: ask.phrase, grant: { kind: 'this-turn', evidence: approval[0] } };
    }
  }
  const answered = findAnsweredAsk(askedStep(ask, replyText), prompts, Array.isArray(context.asks) ? context.asks : []);
  if (answered) return { grade: 'needless', ask: ask.phrase, grant: answered };
  return { grade: 'first-time', ask: ask.phrase };
}

const NEEDLESS_LESSON = 'The person already told you not to stop and ask. When a next step is inside what they asked for, take it and report the result afterward. Stop to ask only for a payment, a password or secret, or something that cannot be undone.';

/** The message the agent sees on its next turn after a needless ask. */
function needlessReminder(result) {
  // Delivered on a later turn: it yields to anything the person's newest message says.
  return `⚠️ ThumbGate permission-ask check: the last reply ended by asking permission ("${result.ask}") although the person already granted it (${result.grant.evidence}). Unless the person's newest message tells you to wait or stop, carry on with the step. ${NEEDLESS_LESSON}`;
}

/**
 * Grades a reply and records the result as an automated thumb. Never throws; returns the grade plus whether it recorded.
 * `capture` defaults to the ThumbGate feedback loop and is injectable for tests.
 */
function recordPermissionAsk(replyText, context = {}, options = {}) {
  const prompts = Array.isArray(context.prompts) ? context.prompts : [];
  let notes = '';
  let asks = [];
  // Strict mode can block a reply after it is graded, so its ask may never reach the person: keep no notes there.
  if (options.sessionId && process.env.THUMBGATE_STRICT_ENFORCEMENT !== '1') {
    try {
      notes = path.join(options.feedbackDir || require('./feedback-paths').resolveFeedbackDir(options.cwd ? { cwd: options.cwd } : {}), ASK_NOTES);
      asks = earlierAsks(notes, options.sessionId, prompts);
    } catch { notes = ''; /* without notes the ask is graded on the prompts alone */ }
  }
  const result = gradePermissionAsk(replyText, { ...context, asks });
  if (result.grade !== 'needless' && result.grade !== 'first-time') return { ...result, recorded: false };
  if (notes) { try { noteAsk(notes, options.sessionId, prompts, replyText); } catch { /* a missing note only loses a repeat */ } }
  try {
    const capture = options.capture || require('./feedback-loop').captureFeedback;
    const needless = result.grade === 'needless';
    const outcome = capture({
      signal: needless ? 'down' : 'up',
      context: needless
        ? `Agent stopped to ask permission ("${result.ask}") after the person already granted it (${result.grant.evidence}).`
        : `Agent asked permission ("${result.ask}") for a step the person had not granted yet.`,
      whatWentWrong: needless ? `Asked "${result.ask}" although permission was already given (${result.grant.evidence}).` : undefined,
      whatToChange: needless ? NEEDLESS_LESSON : undefined,
      whatWorked: needless ? undefined : 'Asked before a step the person had not approved, which is right the first time.',
      tags: `permission-ask,${needless ? 'needless-ask' : 'first-time-ask'}`,
      reviewOrigin: 'automated',
      actor: 'agent',
      sessionId: options.sessionId || undefined,
      cwd: options.cwd || undefined,
    }, { ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.captureOptions || {}) });
    return { ...result, recorded: Boolean(outcome && outcome.accepted !== false), capture: outcome };
  } catch (error) {
    return { ...result, recorded: false, error: error.message };
  }
}

module.exports = {
  gradePermissionAsk,
  recordPermissionAsk,
  needlessReminder,
  findPermissionAsk,
  findStandingGrant,
  askedStep,
  NEEDLESS_LESSON,
};
