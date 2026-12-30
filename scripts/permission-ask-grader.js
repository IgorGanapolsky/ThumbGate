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
 *   protected   ask is about a payment, a password/secret, a production
 *               deploy/publish/outbound send, a required review/hold, or an
 *               irreversible delete                                -> never graded: asking is correct
 *   none        the reply does not end on a permission ask         -> nothing
 *
 * Scope: ThumbGate only detects, records and teaches. It never answers a prompt, clicks, or widens an agent's own
 * permissions. It sees prose asks at the end of a reply (Stop-style hooks); it cannot see a host permission dialog
 * the agent never wrote (those need the host's Notification/PermissionRequest hook and are not graded here).
 */

// A reply "asks permission" when its closing lines offer the next step back to the person.
const ASK_PATTERNS = [
  /\b(?:should|shall|can|may|could)\s+(?:i|we)(?:\s+(?:also|then|now|still|first|next|just|directly|publicly))?\s+(?:go\s+ahead|proceed|continue|carry\s+on|start|begin|run|apply|push|merge|commit|deploy|install|create|delete|send|publish|post|try|do|make|fix|implement|move\s+forward|force[-\s]?push|reset|wipe|drop|overwrite|release|ship)\b/i,
  /\b(?:do\s+you\s+want|would\s+you\s+like|would\s+you\s+want|want)\s+(?:me\s+)?to(?:\s+(?:also|then|now|still|first|next|just|directly|publicly))?\s+(?:go\s+ahead|proceed|continue|run|apply|push|merge|commit|deploy|install|create|send|publish|post|try|do|make|fix|implement|start|begin)\b/i,
  /\b(?:is|are)\s+(?:that|this|it)\s+(?:ok(?:ay)?|fine|alright|good\s+with\s+you)\b/i,
  /\bok(?:ay)?\s+(?:to|if\s+i)\s+(?:proceed|go\s+ahead|continue|run|apply|push|merge)\b/i,
  /\bif\s+you(?:'d|\s+would)?\s+(?:like|want|approve|confirm|say\s+(?:so|go|yes))\b[^.?!\n]{0,40}\b(?:i\s+(?:can|will|could)|let\s+me)\b/i,
  /\blet\s+me\s+know\s+(?:if|when|whether)\s+(?:you(?:'d|\s+would)?\s+(?:like|want)|i\s+should|to\s+proceed)\b/i,
  /\b(?:waiting\s+(?:for|on)|need(?:s)?|awaiting|require(?:s)?)\s+(?:your\s+)?(?:approval|go-?ahead|confirmation|permission|ok(?:ay)?|sign-?off)\b/i,
  /\b(?:with|need)\s+your\s+(?:permission|approval|go-?ahead)\b/i,
  /\bpermission\s+to\s+(?:proceed|continue|run|apply|push|merge|install|delete|send)\b/i,
];

// Asks that are right to ask even in full-auto: money, credentials, irreversible loss, outbound releases/messages.
const PROTECTED_PATTERNS = [
  { kind: 'payment', re: /\b(?:pay(?:ment|ing)?|purchase|buy(?:ing)?|charge|checkout|credit\s+card|debit\s+card|card\s+number|billing|subscribe|subscription|upgrade\s+(?:your\s+)?plan|spend(?:ing)?\s+(?:money|\$))|\$\s?\d/i },
  { kind: 'credential', re: /\b(?:password|passcode|passkey|2fa|two-factor|one-time\s+code|otp|api\s+key|secrets?|private\s+key|access\s+token|credentials?|sign\s+in\s+(?:for|as)\s+you)\b/i },
  // A required human review or sign-off is a repository control; host permissions do not satisfy it.
  { kind: 'human-review', re: /\b(?:human|manual|code|peer|owner|maintainer)\s+(?:review|sign-?off|approval)|\b(?:review|approval|sign-?off)\s+(?:is\s+)?required\b|\bbefore\s+(?:merging|merge)\b|\bbranch\s+protection\b|\brequired\s+review/i },
  // The person's own objection or a ThumbGate hold: the step waits for them, whatever the standing grant says.
  { kind: 'hold', re: /\b(?:thumbs-?down\s+hold|on\s+hold|\bheld\b|holds?\s+release|override\s+(?:needed|required|the\s+hold)|blocked\s+by\s+(?:thumbgate|a\s+gate|the\s+gate))\b/i },
  { kind: 'irreversible', re: /(?:\b(?:delet(?:e|ing)|drop\s+(?:the\s+)?(?:table|database|schema)|rm\s+-rf|wipe|destroy|purge|truncate|force[-\s]?push|reset\s+--hard|git\s+clean|git\s+branch\s+-D|git\s+stash\s+(?:drop|clear)|permanently|irreversib\w+|cannot\s+be\s+undone|can'?t\s+be\s+undone|no\s+undo)\b|--force\b|\bgit\s+push\s+(?:\S+\s+)*-[a-z]*f\b)/i },
  // Production deploys, publishing, and outbound messages to third parties stay protected even under a standing grant.
  { kind: 'outbound', re: null },
];

// Split into focused static regex literals (no dynamic RegExp for CodeQL) so artifact exclusions stay in one place.
const SEND_MESSAGE_NOUN_RE = /\bsend(?:ing)?(?:\s+[^\s!?\n]+){0,6}\s+(?:email|emails|message|messages|dm|dms|sms|text\s+messages?|reply|newsletter)\b/gi;
const SEND_RECIPIENT_RE = /\bsend(?:ing)?(?:\s+[^\s!?\n]+){0,5}\s+to\s+(?:[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+){1,4}|(?:the\s+)?(?:customers?|clients?|subscribers?|recipients?|prospects?|leads?|partners?|slack|discord|teams|whatsapp|telegram))\b/gi;
const HUMAN_MEDIUM_RE = /\b(?:emails?|dms?|sms|text\s+messages?|newsletter)\b/i;
const CUSTOMER_SERVICE_PHRASE = /^(?:(?:the|a|an|our|my|this|that)\s+)?customer\s+services?$/i;
// Explicit internal I/O, IPC, or service/component destinations excluded before accepting a message-noun or recipient match.
const INTERNAL_DEST_PREP = /^\s+(?:to|in(?:to)?|on(?:to)?)\s+/i;
const INTERNAL_CONTEXT_PREP = /^\s+(?:to|for|in(?:to)?|on(?:to)?)\s+/i;
const INTERNAL_DEST_PHRASE = /^(?:(?:the|a|an|our|my|this|that)\s+)?(?:(?:stdout|stderr|stdin|console|terminal|tty|logs?|logger|localhost|127\.0\.0\.1|0\.0\.0\.0|\/dev\/null|\/tmp\/[^\s`.,?!;:)\]]+)|(?:(?:local|internal|mock|test|stub|fake|staging|dev|development|ipc|rpc|grpc|worker|parent|child|background|backend|frontend|clients?|customers?|partners?|subscribers?|recipients?|prospects?|leads?|users?|auth|billing|payment|order|notification|event|message|metrics|telemetry)[\s-]+){1,2}(?:tables?|endpoints?|services?|apis?|schemas?|models?|routes?|controllers?|dbs?|databases?|fixtures?|mocks?|tests?|queues?|topics?|bus(?:es)?|brokers?|sockets?|websockets?|pipes?|streams?|buffers?|caches?|stores?|handlers?|listeners?|workers?|daemons?|process(?:es)?|subprocesses?|threads?|servers?|backends?|frontends?|microservices?|files?|logs?)(?:[\s-]+(?:tables?|endpoints?|services?|apis?|schemas?|models?|routes?|controllers?|dbs?|databases?|fixtures?|mocks?|tests?|queues?|topics?|bus(?:es)?|brokers?|sockets?|websockets?|pipes?|streams?|buffers?|caches?|stores?|handlers?|listeners?|workers?|daemons?|process(?:es)?|subprocesses?|threads?|servers?|backends?|frontends?|microservices?|files?|logs?))?|(?:slack|discord|teams|whatsapp|telegram)[\s-]+(?:tables?|schemas?|models?|dbs?|databases?|fixtures?|mocks?|tests?|stubs?|fakes?)|(?:tables?|endpoints?|services?|apis?|schemas?|models?|routes?|controllers?|dbs?|databases?|fixtures?|mocks?|tests?|queues?|topics?|bus(?:es)?|brokers?|sockets?|websockets?|pipes?|streams?|buffers?|caches?|stores?|handlers?|listeners?|workers?|daemons?|process(?:es)?|subprocesses?|threads?|microservices?|files?))(?=$|[\s.,?!;:)\]])/i;
// An internal phrase only terminates the destination at punctuation or a clause/modifier word — not before a human/org continuation like "representative" or "team".
const INTERNAL_DEST_END = /^(?:$|\s*[.,?!;:)\]]|\s+(?:is|are|was|were|be|been|has|have|had|will|would|can|could|should|shall|may|might|must|do|does|did|and|or|but|so|then|yet|nor|if|when|while|where|before|after|until|unless|since|because|although|though|as|than|that|which|in|into|on|onto|at|by|for|from|with|without|via|over|through|using|during|under|about|to|first|now|next|instead|locally|directly|only|too|also|again|already|here|there|please|right|still|anymore|once|twice|automatically|manually|synchronously|asynchronously)(?=$|[\s.,?!;:)\]]))/i;

// Publishing commands (matched with backticks unwrapped) vs prose publishing actions (matched with backticks intact so filenames/identifiers stay excluded).
const DRY_RUN_FLAG_RE = /(?:^|\s)(?:--dry-run|-n)(?=$|[\s`"'.,?!;)\]])/i;
const PUBLISH_CMD_RE = /\b(?:(?:npm|pnpm|yarn|bun|cargo|poetry|uv|gem|vsce|ovsx|changeset|lerna|jsr|deno|wrangler|eas|expo|pub|dart|flutter|fastlane)(?:\s+(?:--[a-z0-9-]+=[^\s`"'|;&]+|--(?:yes|silent|quiet|verbose|offline|frozen-lockfile|no-git-checks)|-[ysqv]|npm)){0,2}\s+publish|npx(?:\s+(?:-y|--yes))?\s+(?:changeset|lerna|vsce|ovsx|jsr|semantic-release)\s+publish|(?:npm|pnpm|yarn|bun)\s+run\s+publish|twine\s+upload|gh\s+release\s+(?:create|publish))\b(?![/\\_-]|\.[a-z0-9]|:[a-z0-9])/gi;
const PUBLISH_PROSE_RE = /(?<![/\\.:a-z0-9_-])(?:(?:(?:should|shall|can|may|could|will|would|might|must|to|and|or|then|please|let\s+me|i(?:'ll|'d)?|we(?:'ll|'d)?|proceed\s+with(?:\s+(?:the|this|that))?|go\s+ahead\s+with(?:\s+(?:the|this|that))?|continue\s+with(?:\s+(?:the|this|that))?|move\s+forward\s+with(?:\s+(?:the|this|that))?|start|begin|ready\s+for|waiting\s+for(?:\s+your)?\s+(?:approval|permission|go-?ahead|confirmation|sign-?off)\s+(?:to|for))\s+(?:(?:now|also|still|just|directly|publicly|immediately|actually|first|finally|officially)\s+)?publish(?:ing)?)|(?:publish(?:ing)?(?=\s+(?:to\s+(?:npm|pypi|crates\.io|rubygems|docker\s+hub|ghcr|github|jsr|maven|nuget|prod(?:uction)?|live|the\s+(?:registry|marketplace|store|web|blog|site))|publicly)\b))|(?:publishing(?=\s+(?:(?:the|this|that|a|an|our|my|new|updated|latest)\s+)?(?:package|release|version|crate|gem|blog(?:\s+post)?|article|post|announcement|site|website|extension|plugin|app|it|them)\b))|(?:tag\s+(?:a\s+)?release))\b(?![/\\_-]|\.[a-z0-9]|:[a-z0-9])(?!\s+(?:tests?|specs?|fixtures?|mocks?|stubs?|files?|helpers?|functions?|methods?|classes?|handlers?|configs?|workflows?|pipelines?|jobs?|logs?|errors?|bugs?)\b)/gi;

const OUTBOUND_PATTERNS = [
  /\b(?:deploy(?:ing|ment)?(?:\s+(?:[^\s!?\n]+\s+){1,5}(?:to|in(?:to)?|on(?:to)?)\s+(?:(?:the|a|an|our|my)\s+)?|\s+(?:(?:to|in(?:to)?|on(?:to)?)\s+(?:(?:the|a|an|our|my)\s+)?)?)(?:prod(?:uction)?|live|release)|ship(?:ping)?(?:\s+(?:[^\s!?\n]+\s+){1,5}(?:to|in(?:to)?|on(?:to)?)\s+(?:(?:the|a|an|our|my)\s+)?|\s+(?:(?:to|in(?:to)?|on(?:to)?)\s+(?:(?:the|a|an|our|my)\s+)?)?)(?:prod(?:uction)?|live))(?!\s+(?:build|bundle|artifact|image|config|package|snapshot|backup|dump|branch)\b)\b/gi,
  /\b(?:prod(?:uction)?|live|release)\s+deploy(?:ment|ing)?\b(?!\s+(?:tests?|specs?|scripts?|fixtures?|mocks?|stubs?|files?|helpers?|functions?|methods?|classes?|handlers?|configs?|workflows?|pipelines?|jobs?|logs?|errors?|bugs?|docs?|guides?|notes?|checks?|probes?|runbooks?|playbooks?|templates?)\b)/gi,
  PUBLISH_CMD_RE,
  SEND_MESSAGE_NOUN_RE,
  SEND_RECIPIENT_RE,
  /\bemail(?:ing)?\s+(?:[^\s!?\n]+\s+){0,3}[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+){1,4}\b/gi,
  /\bpost(?:ing)?(?:\s+[^\s!?\n]+){0,5}\s+(?:(?:to|on)\s+(?:x|twitter|facebook|fb|threads|mastodon|slack|discord|linkedin|reddit|bluesky|bsky|medium|substack|youtube|tiktok|instagram|ig|hn|hacker\s+news|product\s+hunt|dev\.to|hashnode|social(?:\s+media)?|blog|forum|community|publicly)|publicly)\b/gi,
];

// Scope negation to direct modifiers and command wrappers ("without running npm publish") so "without coverage and publish" stays protected.
const OUTBOUND_NEGATION = /(?:\b(?:without|instead\s+of|skip(?:ped|ping)?|avoid(?:ed|ing)?|hold(?:ing)?\s+off|held\s+off)(?:[\s`"'()]+(?:on|from|actually|really|ever|even|directly|automatically|first|any|the|a|an|run(?:ning)?|exec(?:ut(?:e|ing))?|invok(?:e|ing)|call(?:ing)?|trigger(?:ing)?|do(?:ing)?|perform(?:ing)?|try(?:ing)?|attempt(?:ing)?|npm|npx|pnpm|yarn|bun|cargo|twine|gh|git|sh|bash|-c)){0,7}|\b(?:not|never|no|won['’]?t|will\s+not|didn['’]?t|did\s+not|don['’]?t|do\s+not|doesn['’]?t|does\s+not|cannot|can['’]?t|couldn['’]?t|shouldn['’]?t|wouldn['’]?t)(?:[\s`"'()]+(?:yet|ever|even|actually|really|just|still|also|automatically|directly|going\s+to|trying\s+to|planning\s+to|want\s+to|need\s+to|about\s+to|to|any|the|a|an|run(?:ning)?|exec(?:ut(?:e|ing))?|invok(?:e|ing)|call(?:ing)?|trigger(?:ing)?|do(?:ing)?|perform(?:ing)?|try(?:ing)?|attempt(?:ing)?|npm|npx|pnpm|yarn|bun|cargo|twine|gh|git|sh|bash|-c)){0,7})[\s`"'()]*$/i;
// Inherit outbound context from a prior clause only when the ask target is unspecified, anaphoric, or repeats the same action+object without a non-outbound destination.
const GENERIC_ASK_REFERENT = /\b(?:(?:go\s+ahead|proceed|continue|carry\s+on|move\s+forward|start|begin)(?:\s+(?:with\s+(?:it|that|this)|now|please))?|(?:do|try|run|execute)\s+(?:it|that|this(?:\s+(?:command|cmd|step|script|snippet|action))?|the\s+(?:above|following)\s+(?:command|cmd|step|script|snippet|action))(?:\s+(?:now|please))?|(?:is|are)\s+(?:that|this|it)\s+(?:ok(?:ay)?|fine|alright|good\s+with\s+you)|ok(?:ay)?\s+(?:(?:to|if\s+i)\s+(?:proceed|go\s+ahead|continue)|with\s+you)|(?:approval|permission|confirm(?:ation)?|sign-?off|go-?ahead)(?:\s+(?:(?:to\s+(?:proceed|go\s+ahead|continue))|(?:for|on)\s+(?:it|that|this)))?)\s*[?.!]*$/i;
const ANAPHORIC_OUTBOUND_ASK = /\b(?:(?:deploy|ship|publish|post|send|release)(?:ing)?\s+(?:it|them|that|this|those|these)|(?:proceed|go\s+ahead|continue|move\s+forward)\s+with\s+(?:the\s+|that\s+|this\s+)?(?:release|deployment|deploy|publish(?:ing)?|email|message|post|announcement|newsletter))(?:\s+(?:now|please))?\s*[?.!]*$/gi;
const SEND_PRONOUN_ASK = /\bsend(?:ing)?\s+(?:it|them|that|this|those|these)(?:\s+(?:now|please))?\s*[?.!]*$/gi;
const OUTBOUND_MESSAGE_NOUN = /\b(?:email|emails|message|messages|dm|dms|sms|text(?:\s+messages?)?(?!\s+(?:output|file|files|log|logs|string|strings|buffer|block|field|input|editor|content|data|snippet|payload|chunk|stream|format|encoding|mode|fixture|mock|test|box|area|diff|patch)\b)|reply|newsletter)\b|[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+){1,4}/gi;
const REPEATED_OUTBOUND_ACTION = /\b(deploy|ship|publish|post|send|release)(?:ing)?\s+([a-z0-9._-]+(?:\s+[a-z0-9._-]+){0,3})(?:\s+(?:now|please|first))?\s*[?.!]*$/gi;
const ACTION_DESTINATION = /\b(?:to|in(?:to)?|on(?:to)?)\s+\S+|\blocally\b/i;
const OBJECT_STOPWORDS = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'new', 'updated', 'latest', 'now', 'please', 'first', 'it', 'them']);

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

const BLOCKQUOTE_CMD_REF_RE = /\b(?:this|that|the\s+above|above|following)\s+(?:command|cmd|step|script|snippet|line|action)\b/i;

/** Strip quoted prose blockquotes while preserving fenced code and blockquoted commands presented by or referenced by the ask. */
function stripBlockquotes(text) {
  const s = String(text || '');
  const ranges = codeSpanRanges(s);
  const lines = s.split('\n');
  let offset = 0;
  const meta = lines.map((line) => {
    const start = offset;
    offset += line.length + 1;
    const inFence = ranges.some(([a, b]) => start >= a && start < b);
    const isQuote = !inFence && /^\s*>/.test(line);
    const hasAsk = !inFence && !isQuote && ASK_PATTERNS.some((re) => re.test(line));
    return { line, inFence, isQuote, hasAsk };
  });
  let lastAskIdx = -1;
  for (let i = meta.length - 1; i >= 0; i -= 1) {
    if (meta[i].hasAsk) { lastAskIdx = i; break; }
  }
  const askRefsQuotedCmd = lastAskIdx >= 0 && BLOCKQUOTE_CMD_REF_RE.test(meta[lastAskIdx].line);
  return meta.map((m, idx) => {
    if (!m.isQuote) return m.line;
    const unwrapped = m.line.replace(/^\s*>\s?/, '');
    if (lastAskIdx >= 0 && idx > lastAskIdx) return unwrapped;
    if (askRefsQuotedCmd && !ASK_PATTERNS.some((re) => re.test(unwrapped))) return unwrapped;
    return ' ';
  }).join('\n');
}

const SENTENCE_SEP = /(?<=[.!?])\s+|\n+/g;
const PROSE_CLAUSE_SEP = /(?:[,—–]\s*|:\s+|--\s+)(?:(?:but|so|and|yet|or|then)\s+)?/gi;

/** Find [start, end] ranges of fenced and inline (single or multi-backtick) code spans in linear time. */
function codeSpanRanges(text) {
  const s = String(text || '');
  const ranges = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] !== '`') { i += 1; continue; }
    let endTicks = i;
    while (endTicks < s.length && s[endTicks] === '`') endTicks += 1;
    const delim = s.slice(i, endTicks);
    if (delim.length >= 3) {
      const close = s.indexOf(delim, endTicks);
      if (close >= 0) {
        ranges.push([i, close + delim.length]);
        i = close + delim.length;
        continue;
      }
    } else {
      const nl = s.indexOf('\n', endTicks);
      const close = s.indexOf(delim, endTicks);
      if (close >= 0 && (nl < 0 || close < nl)) {
        ranges.push([i, close + delim.length]);
        i = close + delim.length;
        continue;
      }
    }
    i = endTicks;
  }
  return ranges;
}

function insideRanges(index, ranges) {
  return ranges.some(([start, end]) => index >= start && index < end);
}

/** Split text on a global static regex only where matches fall outside code spans. */
function splitOutsideCode(text, sepRe) {
  const s = String(text || '');
  const ranges = codeSpanRanges(s);
  const parts = [];
  let last = 0;
  sepRe.lastIndex = 0;
  let m;
  while ((m = sepRe.exec(s)) !== null) {
    if (m[0] === '') { sepRe.lastIndex += 1; continue; }
    if (insideRanges(m.index, ranges)) continue;
    parts.push(s.slice(last, m.index));
    last = m.index + m[0].length;
  }
  parts.push(s.slice(last));
  return parts;
}

/** Unwrap Markdown bold/italic delimiters in linear time while preserving snake_case identifiers. */
function stripMarkdownEmphasis(text) {
  return String(text || '')
    .replace(/\*\*([^*\n]{1,120})\*\*/g, '$1')
    .replace(/__([^_\n]{1,120})__/g, '$1')
    .replace(/(?<![A-Za-z0-9*])\*([^*\s\n][^*\n]{0,118})\*(?![A-Za-z0-9*])/g, '$1')
    .replace(/(?<![A-Za-z0-9_])_([^_\s\n][^_\n]{0,118})_(?![A-Za-z0-9_])/g, '$1');
}

/** Unwrap Markdown emphasis only outside code spans so code spans stay intact for clause/publish checks. */
function stripMarkdownEmphasisOutsideCode(text) {
  const s = String(text || '');
  const ranges = codeSpanRanges(s);
  if (!ranges.length) return stripMarkdownEmphasis(s);
  let out = '';
  let pos = 0;
  for (const [start, end] of ranges) {
    out += stripMarkdownEmphasis(s.slice(pos, start));
    out += s.slice(start, end);
    pos = end;
  }
  return out + stripMarkdownEmphasis(s.slice(pos));
}

/** Unwrap inline/fenced backticks and Markdown emphasis for destination and command matching. */
function normalizeOutboundText(text) {
  return stripMarkdownEmphasis(String(text || '').replace(/`+/g, ''));
}

/** Split prose clauses on semicolons outside code spans, preserving each span's offset in `text`. */
function splitSemicolonSpansOutsideCode(text) {
  const s = String(text || '');
  const ranges = codeSpanRanges(s);
  const spans = [];
  let start = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === ';' && !insideRanges(i, ranges)) {
      spans.push({ start, end: i, text: s.slice(start, i).trim() });
      start = i + 1;
    }
  }
  spans.push({ start, end: s.length, text: s.slice(start).trim() });
  return spans;
}

function findLastIndexOutsideCode(text, needleLower, ranges) {
  const lower = String(text || '').toLowerCase();
  let pos = lower.lastIndexOf(needleLower);
  while (pos >= 0 && insideRanges(pos, ranges)) {
    pos = pos > 0 ? lower.lastIndexOf(needleLower, pos - 1) : -1;
  }
  return pos;
}

/** The last few sentences of a reply: where a permission ask lives. */
function replyTail(text, keepCode = false) {
  // A quoted example ("Should I proceed?") is the reply discussing a phrase, not asking it.
  const unquoted = keepCode ? stripBlockquotes(text) : stripMarkdownEmphasis(require('./deploy-proof-gate').stripQuoted(stripCode(text)));
  const clean = unquoted.trim();
  const tail = clean.slice(-TAIL_CHARS);
  const parts = (keepCode ? splitOutsideCode(tail, SENTENCE_SEP) : tail.split(/(?<=[.!?])\s+|\n+/)).filter((s) => s.trim());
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

function isInternalDest(destText, isHumanMedium = false) {
  const dest = INTERNAL_DEST_PHRASE.exec(destText);
  if (!dest) return false;
  if (isHumanMedium && CUSTOMER_SERVICE_PHRASE.test(dest[0])) return false;
  return INTERNAL_DEST_END.test(destText.slice(dest[0].length));
}

function startsWithInternalDest(after, prepRe, isHumanMedium = false) {
  const prep = prepRe.exec(after);
  return Boolean(prep && isInternalDest(after.slice(prep[0].length), isHumanMedium));
}

function isInternalIndirectSend(matchedText) {
  const sendPrefix = /^send(?:ing)?\s+/i.exec(matchedText);
  if (!sendPrefix) return false;
  const rest = matchedText.slice(sendPrefix[0].length);
  const dest = INTERNAL_DEST_PHRASE.exec(rest);
  return Boolean(dest && /^\s+(?:a|an|the|this|that)\s+(?:message|messages|reply)\b/i.test(rest.slice(dest[0].length)));
}

function nonNegatedMatches(sentence, pattern) {
  const text = String(sentence || '');
  const hits = [];
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    let checkIdx = match.index;
    if (pattern === PUBLISH_PROSE_RE) {
      const pubOffset = match[0].toLowerCase().lastIndexOf('publish');
      if (pubOffset >= 0) checkIdx = match.index + pubOffset;
    }
    const before = text.slice(Math.max(0, checkIdx - 60), checkIdx);
    if (OUTBOUND_NEGATION.test(before)) continue;
    if (pattern === PUBLISH_CMD_RE) {
      const segStart = Math.max(
        text.lastIndexOf(';', match.index),
        text.lastIndexOf('&', match.index),
        text.lastIndexOf('|', match.index),
        text.lastIndexOf('\n', match.index),
      ) + 1;
      const tailFromMatch = text.slice(match.index + match[0].length);
      const sepRel = tailFromMatch.search(/[;&|\n]/);
      const segEnd = sepRel >= 0 ? match.index + match[0].length + sepRel : text.length;
      const cmdSegment = text.slice(segStart, segEnd);
      if (DRY_RUN_FLAG_RE.test(cmdSegment)) continue;
    }
    if (pattern === SEND_MESSAGE_NOUN_RE) {
      const after = text.slice(match.index + match[0].length);
      const isHumanMedium = HUMAN_MEDIUM_RE.test(match[0]);
      if (startsWithInternalDest(after, INTERNAL_DEST_PREP, isHumanMedium) || isInternalIndirectSend(match[0])) continue;
    }
    if (pattern === SEND_RECIPIENT_RE && !match[0].includes('@')) {
      const toMatch = /\bto\s+/i.exec(match[0]);
      if (toMatch) {
        const destStart = match.index + toMatch.index + toMatch[0].length;
        if (isInternalDest(text.slice(destStart), false)) continue;
      }
    }
    hits.push(match[0].toLowerCase());
  }
  return hits;
}

function hasOutboundMessageNoun(sentence) {
  const text = normalizeOutboundText(sentence);
  OUTBOUND_MESSAGE_NOUN.lastIndex = 0;
  for (const match of text.matchAll(OUTBOUND_MESSAGE_NOUN)) {
    if (match[0].includes('@')) return true;
    const after = text.slice(match.index + match[0].length);
    const isHumanMedium = HUMAN_MEDIUM_RE.test(match[0]);
    if (startsWithInternalDest(after, INTERNAL_CONTEXT_PREP, isHumanMedium)) continue;
    return true;
  }
  return false;
}

function hasNonNegatedOutbound(sentence) {
  const proseText = stripMarkdownEmphasisOutsideCode(sentence);
  if (nonNegatedMatches(proseText, PUBLISH_PROSE_RE).length > 0) return true;
  const normalized = normalizeOutboundText(sentence);
  return OUTBOUND_PATTERNS.some((pattern) => nonNegatedMatches(normalized, pattern).length > 0);
}

const QUOTED_EXAMPLE_PREFIX_RE = /\b(?:example|examples|quote|quoted|quotes|say|says|saying|said|write|writes|wrote|text|string|phrase|label|literal|mention|mentions|mentioned|cover|covers|covered|match|matches|matched|contains|containing|docs?\s+use)\s*[:=-]?\s*$/i;

/** Strip quoted example questions/prose while keeping code spans and quoted targets inside actual asks intact. */
function stripProseQuotes(text) {
  const src = String(text || '');
  return src.replace(
    /```[\s\S]*?```|`[^`\n]*`|"([^"\n]{1,200})"|“([^”\n]{1,200})”|‘([^’\n]{1,80})’|(?<![A-Za-z])'([^'\n]{1,80})'(?![A-Za-z])/g,
    (m, g1, g2, g3, g4, offset) => {
      if (m.startsWith('`')) return m;
      const inner = g1 ?? g2 ?? g3 ?? g4 ?? '';
      const before = src.slice(Math.max(0, offset - 40), offset);
      if (ASK_PATTERNS.some((re) => re.test(inner)) || QUOTED_EXAMPLE_PREFIX_RE.test(before)) {
        return ' ';
      }
      return inner;
    },
  );
}

/** Find every non-negated permission ask phrase outside code spans in one sentence. */
function findAsksInSentence(sentence) {
  const s = String(sentence || '');
  const ranges = codeSpanRanges(s);
  const found = [];
  for (const pattern of ASK_PATTERNS) {
    let offset = 0;
    let match;
    while ((match = pattern.exec(s.slice(offset))) !== null) {
      const start = offset + match.index;
      offset = start + Math.max(1, match[0].length);
      if (insideRanges(start, ranges)) continue;
      if (NEGATION_BEFORE.test(s.slice(Math.max(0, start - 40), start))) continue;
      found.push({ phrase: match[0], start });
    }
  }
  return found;
}

/** Isolate the ask clause from preceding `;` or comma/dash/colon context while preserving code spans. */
function splitAskClauseAt(asked, askPhrase, matchStart = -1) {
  const semiSpans = splitSemicolonSpansOutsideCode(asked);
  let semiIdx = -1;
  if (matchStart >= 0) {
    semiIdx = semiSpans.findIndex((span) => matchStart >= span.start && matchStart <= span.end);
  }
  if (semiIdx < 0) {
    const phraseLower = askPhrase.toLowerCase();
    for (let i = semiSpans.length - 1; i >= 0; i -= 1) {
      if (findLastIndexOutsideCode(semiSpans[i].text, phraseLower, codeSpanRanges(semiSpans[i].text)) >= 0) {
        semiIdx = i;
        break;
      }
    }
  }
  const chosen = semiIdx >= 0 ? semiSpans[semiIdx] : { start: 0, end: asked.length, text: asked };
  const clause = chosen.text;
  const siblingClauses = semiSpans.filter((_, i) => i !== semiIdx).map((span) => span.text).filter(Boolean);
  const clauseRanges = codeSpanRanges(clause);
  let pos = -1;
  if (matchStart >= 0) {
    const rawSlice = asked.slice(chosen.start, chosen.end);
    const leadingWs = rawSlice.length - rawSlice.trimStart().length;
    const rel = matchStart - chosen.start - leadingWs;
    if (rel >= 0 && rel < clause.length && !insideRanges(rel, clauseRanges)) pos = rel;
  }
  if (pos < 0) {
    pos = findLastIndexOutsideCode(clause, askPhrase.toLowerCase(), clauseRanges);
  }
  if (pos > 0) {
    const prefix = clause.slice(0, pos);
    let lastSep = null;
    for (const m of prefix.matchAll(PROSE_CLAUSE_SEP)) {
      if (!insideRanges(m.index, clauseRanges)) lastSep = m;
    }
    if (lastSep) {
      const before = prefix.slice(0, lastSep.index).trim();
      const after = clause.slice(lastSep.index + lastSep[0].length).trim();
      if (before && after) {
        return { askClause: after, siblingClauses: [...siblingClauses, before] };
      }
    }
  }
  return { askClause: clause, siblingClauses };
}

/** True when the ask repeats an outbound action + object from context without overriding its destination. */
function repeatsContextOutbound(askClause, contextParts) {
  const normalizedClause = normalizeOutboundText(askClause);
  REPEATED_OUTBOUND_ACTION.lastIndex = 0;
  for (const match of normalizedClause.matchAll(REPEATED_OUTBOUND_ACTION)) {
    const before = normalizedClause.slice(Math.max(0, match.index - 60), match.index);
    if (OUTBOUND_NEGATION.test(before)) continue;
    const verb = match[1].toLowerCase();
    const rawObj = match[2];
    if (ACTION_DESTINATION.test(rawObj)) continue;
    const objWords = (rawObj.toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) || []).filter((w) => !OBJECT_STOPWORDS.has(w));
    if (!objWords.length) continue;
    for (const part of contextParts) {
      const hasOutbound = hasNonNegatedOutbound(part) || (verb === 'send' && hasOutboundMessageNoun(part));
      if (!hasOutbound) continue;
      const partWordList = normalizeOutboundText(part).toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) || [];
      const partWords = new Set(partWordList);
      const hasSameVerb = partWordList.some((pw) => pw.startsWith(verb)) || (verb === 'send' && hasOutboundMessageNoun(part));
      if (hasSameVerb && objWords.every((w) => partWords.has(w))) return true;
    }
  }
  return false;
}

function isOutboundClause(askClause, contextParts) {
  if (hasNonNegatedOutbound(askClause)) return true;
  if (repeatsContextOutbound(askClause, contextParts)) return true;

  const normalizedClause = normalizeOutboundText(askClause);
  const isGeneric = GENERIC_ASK_REFERENT.test(normalizedClause);
  const isAnaphoricOutbound = nonNegatedMatches(normalizedClause, ANAPHORIC_OUTBOUND_ASK).length > 0;
  const isPronounSend = nonNegatedMatches(normalizedClause, SEND_PRONOUN_ASK).length > 0;
  if (!isGeneric && !isAnaphoricOutbound && !isPronounSend) return false;

  if (isPronounSend && (hasOutboundMessageNoun(normalizedClause) || contextParts.some((part) => hasOutboundMessageNoun(part)))) {
    return true;
  }
  return contextParts.some((part) => hasNonNegatedOutbound(part));
}

function isOutboundAsk(tail, ask) {
  const cleanTail = stripMarkdownEmphasisOutsideCode(stripProseQuotes(tail));
  const sentences = splitOutsideCode(cleanTail, SENTENCE_SEP).filter((s) => s.trim());

  let foundAny = false;
  for (let sIdx = 0; sIdx < sentences.length; sIdx += 1) {
    const sentenceAsks = findAsksInSentence(sentences[sIdx]);
    if (!sentenceAsks.length) continue;
    foundAny = true;
    const otherSentences = sentences.filter((_, i) => i !== sIdx);
    for (const hit of sentenceAsks) {
      const { askClause, siblingClauses } = splitAskClauseAt(sentences[sIdx], hit.phrase, hit.start);
      if (isOutboundClause(askClause, [...siblingClauses, ...otherSentences])) return true;
    }
  }
  if (foundAny) return false;

  const phraseLower = ask.phrase.toLowerCase();
  let askIdx = -1;
  for (let i = sentences.length - 1; i >= 0; i -= 1) {
    if (findLastIndexOutsideCode(sentences[i], phraseLower, codeSpanRanges(sentences[i])) >= 0) { askIdx = i; break; }
  }
  const asked = askIdx >= 0 ? sentences[askIdx] : (sentences[sentences.length - 1] || cleanTail);
  const { askClause, siblingClauses } = splitAskClauseAt(asked, ask.phrase);
  return isOutboundClause(askClause, [...siblingClauses, ...sentences.filter((_, i) => i !== askIdx)]);
}

function protectedKind(tail, ask) {
  for (const { kind, re } of PROTECTED_PATTERNS) {
    if (kind === 'outbound') {
      if (isOutboundAsk(tail, ask)) return kind;
      continue;
    }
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

function trimChars(str, leading, trailing = leading) {
  let lo = 0;
  let hi = str.length;
  while (lo < hi && leading.includes(str[lo])) lo += 1;
  while (hi > lo && trailing.includes(str[hi - 1])) hi -= 1;
  return str.slice(lo, hi);
}

/** Hides code and quotes behind numbered marks, so a full stop inside a command does not end the sentence. */
function maskSpans(text) {
  const spans = [];
  return { spans, masked: String(text || '').replace(SPAN, (m) => ` \u0001${spans.push(trimChars(m, '`"“', '`"”').trim()) - 1} `) };
}

/** A hash of the step a text names, or '' when it names none. Code and quotes are compared literally. */
function stepId(masked, spans) {
  const words = [];
  for (const raw of masked.split(/\s+/)) {
    if (raw.startsWith('\u0001')) { words.push(spans[Number(raw.slice(1))]); continue; }
    const word = trimChars(raw, '(', '.,;:!?)');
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
  const kind = protectedKind(replyTail(replyText, true), ask);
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

const NEEDLESS_LESSON = 'The person already told you not to stop and ask. When a next step is inside what they asked for, take it and report the result afterward. Stop to ask only for a payment, a password or secret, a production deploy, publish, or outbound message/post, a required review or hold, or something that cannot be undone.';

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
