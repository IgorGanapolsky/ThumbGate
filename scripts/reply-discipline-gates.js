#!/usr/bin/env node
'use strict';

/**
 * reply-discipline-gates.js — the owner's anti-babysitting laws as
 * hook gates on what the agent says to the person.
 *
 *   pre  (PreToolUse on mcp__hearthbot__post_message / request_decision /
 *        edit_message, the tools Claude project threads use to reply):
 *     - deny a reply that hands the person a manual step ("please paste",
 *       "you need to", "sign in and"); 2FA / verification codes are exempt;
 *     - deny a completion claim ("done", "deployed", "verified") when nothing
 *       in the current turn proves it (patterns from hook-stop-anti-claim.js);
 *     - deny a permission-prompt or limit-reached statement that carries no
 *       check time, source, "unchecked" or guess label;
 *   stop (Stop): block once when the final plain-text reply hands over a
 *        manual step.
 *
 * Off unless THUMBGATE_PR_DISCIPLINE=1 or <project>/config/pr-discipline.json
 * has {"enabled": true}. Fails open on any internal error.
 */

const fs = require('node:fs');
const path = require('node:path');

const REPLY_TOOLS = new Set([
  'mcp__hearthbot__post_message',
  'mcp__hearthbot__request_decision',
  'mcp__hearthbot__edit_message',
]);

// Phrases that hand the person work the agent should do itself.
const MANUAL_STEP_PATTERNS = [
  /\bplease\s+(?:paste|run|click|open|upload|copy|send me|share|check|install|log ?in|sign ?in|restart|add|enable|set|configure|approve)\b/i,
  /\byou(?:'ll| will)?\s+need\s+to\b/i,
  /\byou\s+(?:have|must|should)\s+to?\s*(?:run|paste|click|open|sign|log|upload|copy|install|restart|configure)\b/i,
  /\bsign\s+in\s+and\b/i,
  /\blog\s+in\s+and\b/i,
  /\bcan\s+you\s+(?:paste|run|click|open|upload|copy|send|share|install|restart|sign|log)\b/i,
  /\bcould\s+you\s+(?:paste|run|click|open|upload|copy|send|share|install|restart|sign|log)\b/i,
  /\brun\s+(?:this|the following)\s+(?:command|on your)\b/i,
  // Status-list hand-offs (field report, 12 Dec 2026): "these items still need you", "it needs your login",
  // "that's your call", "- Reconnect Slack in your connector settings". None matched the patterns above.
  /\b(?:still\s+)?need(?:s|ing)?\s+(?:you|the\s+(?:user|owner|operator))\b/i,
  /\bneeds?\s+your\s+(?:login|log-?in|sign-?in|account|password|credentials?|hands?|action|input|help)\b/i,
  /\b(?:it'?s|that'?s|this\s+is)\s+(?:all\s+)?your\s+call\b/i,
  /^\s*(?:[-*•]\s+|\d+[.)]\s+)?(?:\*\*)?(?:reconnect|re-?authori[sz]e|top\s+up|sign\s+in\s+to|log\s+in\s+to)\b/i,
];
const MANUAL_STEP_EXEMPT = /\b(?:2fa|two[-\s]factor|mfa|one[-\s]time\s+code|verification\s+code|passkey|authenticator)\b/i;
// "Nothing needs you" reports the opposite of a hand-off.
const NOTHING_NEEDS_YOU = /\b(?:nothing|no\s+(?:action|step|task|item)s?)\s+(?:else\s+)?(?:still\s+)?needs?\s+(?:you|the\s+(?:user|owner|operator))\b/i;


function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function parseJson(text, fallback = {}) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function loadConfig(options = {}) {
  const env = options.env || process.env;
  const dirs = [options.projectDir, env.CLAUDE_PROJECT_DIR, options.cwd, process.cwd()].filter(Boolean);
  for (const dir of dirs) {
    const file = path.join(dir, 'config', 'pr-discipline.json');
    if (fs.existsSync(file)) {
      const cfg = parseJson(fs.readFileSync(file, 'utf8'), {});
      return { ...cfg, enabled: cfg.enabled === true || env.THUMBGATE_PR_DISCIPLINE === '1' };
    }
  }
  return { enabled: env.THUMBGATE_PR_DISCIPLINE === '1' };
}

// The 2FA exemption covers only the sentence that asks for the code, so an
// unrelated manual step elsewhere in the same reply is still caught.
// Quoted or code text names a phrase rather than asking for it: a reply that explains the gate ('it looked for
// "please paste"') must not trip it (field report, 12 Dec 2026). Same rule as stripQuotedAndCode in claim-gate-stop.js.
function stripQuotedAndCode(text) {
  const out = [];
  let inFence = false;
  for (const line of String(text || '').split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence || /^\s*>/.test(line)) continue;
    out.push(line.replace(/`[^`]*`/g, ' ').replace(/["“][^"”]{3,200}["”]/g, ' '));
  }
  return out.join('\n');
}

function findManualStep(text) {
  const sentences = stripQuotedAndCode(text).split(/(?<=[.!?])\s+|\n+/);
  for (const sentence of sentences) {
    if (!sentence || MANUAL_STEP_EXEMPT.test(sentence) || NOTHING_NEEDS_YOU.test(sentence)) continue;
    for (const p of MANUAL_STEP_PATTERNS) {
      const m = sentence.match(p);
      if (m) return m[0];
    }
  }
  return null;
}

// State claims (field reports, 29 Dec 2026): a reply said a permission prompt was waiting when it had closed, and
// that a daily limit was reached from an old note. The gate cannot tell whether the claim is true. It asks the reply
// to say what the claim rests on: a check time, a source, or that it is a guess or unchecked.
const STATE_CLAIM_PATTERNS = [
  /\b(?:is|are)\s+(?:still\s+)?(?:waiting|stuck)\s+(?:on|at)\s+(?:a|an|the|its own|your)\s+(?:(?:permission|approval|install)\s+)?prompt\b/gi,
  /\b(?:permission|approval)\s+(?:prompt|request|dialog)s?\b(?:\s+(?!(?:and|but|so|while|because|is|are|was|were|closed|gone)\b)[\w'’-]+){0,8}?(?:\s+(?:is|are)\s+|'s\s+)(?:still\s+|now\s+)?(?:waiting|open|pending|up|showing)\b/gi,
  /\b(?:there(?:'s| is| are)|you have)\s+(?:a|an|\d+)?\s*(?:permission|approval)\s+(?:prompt|request|dialog)s?\s+(?:still\s+)?(?:waiting|open|pending)\b/gi,
  /\b(?:permission|approval)\s+(?:prompt|request|dialog)s?\s+(?:is\s+)?(?:still\s+)?(?:waiting|pending)\s+(?:for|on)\b/gi,
  /\b(?:daily|weekly|monthly|hourly|rate|usage|spend(?:ing)?|run|request|post|api)[ -]?(?:limit|quota|cap)s?\b[^.!?;\n]{0,30}?\b(?:is|are|was|were|has been|have been|got)\s+(?:already\s+|now\s+)?(?:reached|hit|exceeded|used up|exhausted)\b/gi,
  /\b(?:hit|reached|exceeded|exhausted|used up|out of|at)\s+(?:the\s+|our\s+|its\s+|your\s+|my\s+)?(?:(?:daily|weekly|monthly|hourly|rate|usage|spend(?:ing)?)[ -]?){1,2}(?:limit|quota|cap)s?\b/gi,
  /\b(?:is|are|we're|it's)\s+(?:still\s+|now\s+)?rate[- ]limited\b/gi,
];
// The speaker's own limit ("I've hit my usage limit") is seen first hand, not recalled from a note (false block in
// the 427-message replay, 29 Dec 2026). "We" and unnamed limits still need a basis.
const OWN_LIMIT_REPORT = /\bI(?:['’]ve|['’]m|\s+have|\s+am)?\s+(?:(?:just|now|currently|already)\s+)?$/i;
// A question asks whether the state holds; it does not assert it.
const QUESTION_OPENER = /^\W*(?:have|has|had|are|is|am|was|were|do|does|did|can|should|what|why|when|how|which|who|where)\b/i;
// Plans, conditions and denials do not report a present state.
const STATE_CLAIM_EXEMPT = /\b(?:if|when|whenever|once|unless|until|in case|would|might|may|could|will|no|not|never|nothing|whether|as soon as)\b|\b\w+n['’]t\b/i;
// A case the code handles is not a report that it happened ("a test for the case where the limit is reached").
const HYPOTHETICAL_CASE = /\b(?:(?:for|handles?|covers?|tests?)\s+(?:the|a)\s+case\s+(?:where|in which)|(?:each|every) time)\b/i;
// Where a new clause starts: a plan or denial before this says nothing about the claim after it.
const CLAUSE_BREAK = /[;:]|,\s*(?:and|but|so)\b|\b(?:because|but)\b|\band\b(?=\s+(?:the|a|an|our|its|your|there|we|it)\b)/gi;

/** The claim with the words of its own clause that come before it. */
function claimClause(sentence, match) {
  let start = 0;
  for (const b of sentence.slice(0, match.index).matchAll(CLAUSE_BREAK)) start = b.index + b[0].length;
  return sentence.slice(start, match.index + match[0].length);
}
// What the claim rests on: a clock time, a check, a source, or an admitted guess.
const STATE_CLAIM_BASIS = /\b\d{1,2}(?::\d{2})?\s?(?:AM|PM)\b|(?:\b|T)(?:[01]?\d|2[0-3]):[0-5]\d|\b(?:checked|rechecked|just now|as of|unchecked|last known|I think|I believe|I guess|guess(?:ing)?|probably|likely|according to|per the|says?|said|shows?|showed|returned|reports?|reported)\b|\bsource:/i;
// Saying it was not checked is the honest label, wherever it sits in the sentence.
const ADMITS_UNCHECKED = /\b(?:unchecked|(?:not|never|\w+n['’]t)\s+(?:yet\s+)?(?:been\s+)?(?:re)?checked)\b/i;
// A check or source on the other side of one of these belongs to a different statement. "so" and "because" link
// evidence to its claim, so they do not split.
const BASIS_BREAK = /;|,\s*and\b|\bbut\b|\band\b(?=\s+(?:the|a|an|our|its|your|there|we|it)\b)/gi;
// "Retry after the limit is reached" is a plan; "failed after the limit was reached" reports it.
const LATER_EVENT = /\b(?:after|before)\b[^,;]*$/i;

/** The part of the sentence whose check or source can vouch for this claim. */
function basisScope(sentence, match) {
  let start = 0;
  let end = sentence.length;
  for (const b of sentence.matchAll(BASIS_BREAK)) {
    if (b.index < match.index) start = b.index + b[0].length;
    else if (b.index >= match.index + match[0].length) { end = b.index; break; }
  }
  return sentence.slice(start, end);
}

// A condition still governs a "because" clause inside it: "If the job fails because the API is rate limited, ..."
const OPEN_CONDITION = /(?:^\W*|[;,]\s*)(?:if|when|whenever|unless|once|in case)\b[^,;]*$/i;

/** The semicolon-separated part of the sentence that holds this position. */
function partAround(sentence, index) {
  const end = sentence.indexOf(';', index);
  return sentence.slice(sentence.lastIndexOf(';', index) + 1, end < 0 ? sentence.length : end);
}

function isUnbasedClaim(sentence, match) {
  // Only words up to the end of the claim can turn it into a plan or a denial.
  if (OWN_LIMIT_REPORT.test(sentence.slice(0, match.index))) return false;
  const clause = claimClause(sentence, match);
  if (HYPOTHETICAL_CASE.test(clause)) return false;
  if (STATE_CLAIM_EXEMPT.test(clause) || OPEN_CONDITION.test(sentence.slice(0, match.index))) return false;
  if (sentence.trimEnd().endsWith('?') && QUESTION_OPENER.test(clause.trim())) return false;
  if (LATER_EVENT.test(sentence.slice(0, match.index)) && /\b(?:is|are)\b/i.test(match[0])) return false;
  return !STATE_CLAIM_BASIS.test(basisScope(sentence, match));
}

function findUnbasedStateClaim(text) {
  const sentences = stripQuotedAndCode(text).split(/(?<=[.!?])\s+|\n+/);
  for (const sentence of sentences) {
    if (!sentence) continue;
    for (const p of STATE_CLAIM_PATTERNS) {
      // Every occurrence: an exempt first one says nothing about the next.
      for (const m of sentence.matchAll(p)) {
        // The admission has to be in the claim's own part, not across a semicolon.
        if (!ADMITS_UNCHECKED.test(partAround(sentence, m.index)) && isUnbasedClaim(sentence, m)) return m[0];
      }
    }
  }
  return null;
}

function replyTextFromInput(toolName, input = {}) {
  if (toolName === 'mcp__hearthbot__request_decision') {
    const opts = Array.isArray(input.options) ? input.options.map((o) => `${o.label || ''} ${o.consequence || ''}`) : [];
    return [input.question, input.reason, ...opts].filter(Boolean).join('\n');
  }
  return String(input.text || '');
}

/** Tool calls and results since the person's last message, as one string. */
function currentTurnEvidence(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
  let lines;
  try { lines = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n'); } catch { return ''; }
  const parts = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const entry = parseJson(lines[i], null);
    if (!entry) continue;
    const content = entry.message && Array.isArray(entry.message.content) ? entry.message.content : [];
    if (entry.type === 'user') {
      const isToolResult = content.some((b) => b && b.type === 'tool_result');
      if (!isToolResult) break; // reached the person's message: turn start
      for (const b of content) {
        if (b && b.type === 'tool_result') {
          const c = Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('\n') : String(b.content || '');
          parts.push(c.slice(0, 2000));
        }
      }
    } else if (entry.type === 'assistant') {
      for (const b of content) {
        if (b && b.type === 'tool_use') {
          const inp = b.input || {};
          parts.push(`${b.name}: ${inp.command || inp.file_path || inp.url || JSON.stringify(inp).slice(0, 300)}`);
        }
      }
    }
  }
  return parts.join('\n');
}

// Cloud project threads pass an empty transcript_path (seen 29 Dec 2026), so the turn cannot be read there and every
// completion claim was denied, proven or not. The gate-check hook logs each tool call to the audit trail; read this
// session's recent ones from it. The log has no turn ids, so the window is time-based.
const AUDIT_WINDOW_MS = 10 * 60 * 1000;
const AUDIT_TAIL_BYTES = 512 * 1024;
// Tools whose input is the agent's own prose or notes: naming a check there does not run it.
const NOT_EVIDENCE_TOOLS = /^mcp__(?:hearthbot|memory)__/;

function tailLines(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, bytes));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString('utf8').split('\n');
  } finally { fs.closeSync(fd); }
}

/** Commands and URLs of this session's permitted tool calls in the last few minutes, as one string. */
function recentAuditEvidence(payload, options = {}) {
  if (!payload.session_id) return '';
  try {
    const file = options.auditLogPath || require('./audit-trail').getAuditLogPath({ cwd: payload.cwd });
    const since = (options.now || Date.now()) - AUDIT_WINDOW_MS;
    const parts = [];
    for (const line of tailLines(file, AUDIT_TAIL_BYTES)) {
      const e = parseJson(line, null);
      if (!e || e.sessionId !== payload.session_id) continue;
      if (!(Date.parse(e.timestamp) >= since) || NOT_EVIDENCE_TOOLS.test(String(e.toolName))) continue;
      const inp = e.toolInput || {};
      const what = inp.command || inp.url;
      // A warned call still runs; so does a gate deny that the default posture turned into a warning.
      const verdict = e.enforcedDecision || e.decision;
      if (verdict === 'allow' || verdict === 'warn') {
        if (what) parts.push({ tool: e.toolName, what });
      } else if (!what && (verdict === 'deny' || verdict === 'ask')) {
        // A later stage (the security baseline) logs its refusal without the command, after the engine's allow.
        const at = parts.map((p) => p.tool).lastIndexOf(e.toolName);
        if (at !== -1) parts.splice(at, 1);
      }
    }
    return parts.map((p) => `${p.tool}: ${p.what}`).join('\n');
  } catch { return ''; }
}

function evaluateReply(toolName, input, payload = {}, deps = {}) {
  const text = replyTextFromInput(toolName, input);
  const manual = findManualStep(text);
  if (manual) {
    return {
      deny: true,
      rule: 'no-manual-steps',
      reason: `ThumbGate anti-babysitting: this reply hands the person a manual step ("${manual}"). Do the step yourself with your tools (MCP, connector, Remote Control, browser). If a safety rule truly blocks it, say so in one line without a to-do list. 2FA or a verification code is the only exception.`,
    };
  }
  const state = findUnbasedStateClaim(text);
  if (state) {
    return {
      deny: true,
      rule: 'state-claim-basis',
      reason: `ThumbGate state-claim-basis: the reply states "${state}" without saying what it rests on. Check it live now and give the time ("checked 3:40 PM"), or label it "unchecked, last known <source>" or as a guess. If it cannot be checked and does not matter, leave it out.`,
    };
  }
  const anti = deps.antiClaim || require('./hook-stop-anti-claim');
  const claim = anti.findClaim(text);
  if (claim) {
    // Only what ran this turn counts; naming a check in the reply is not proof.
    const hasTranscript = payload.transcript_path && fs.existsSync(payload.transcript_path);
    const evidence = hasTranscript ? currentTurnEvidence(payload.transcript_path) : recentAuditEvidence(payload, deps);
    if (!evidence || !anti.hasProof(evidence)) {
      return {
        deny: true,
        rule: 'proof-before-claim',
        reason: `ThumbGate proof-before-claim: the reply claims "${claim}" but this turn ran nothing that proves it. Run the check (tests, curl, the PR's checks) in this turn and quote its output, or label the work as partial.`,
      };
    }
  }
  return { deny: false };
}

function lastAssistantText(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
  const lines = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const entry = parseJson(lines[i], null);
    if (entry && entry.type === 'assistant' && entry.message && Array.isArray(entry.message.content)) {
      const text = entry.message.content.filter((b) => typeof b.text === 'string').map((b) => b.text).join('\n');
      if (text) return text;
    }
  }
  return '';
}

/**
 * `--only-under=<dir>` (what cloud-setup wires into user-level settings): the gate is on only when the session works
 * inside <dir>, so other projects on the same machine keep their own behaviour (Codex review on #6203).
 */
function onlyUnderRoot(argv = []) {
  const arg = argv.find((a) => String(a).startsWith('--only-under='));
  return arg ? path.resolve(arg.slice('--only-under='.length)) : null;
}

function isInside(dir, root) {
  if (!dir) return false;
  const rel = path.relative(root, path.resolve(dir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function gateEnabled(payload, options = {}) {
  const env = options.env || process.env;
  const root = onlyUnderRoot(options.argv || process.argv.slice(3));
  if (root) return isInside(payload.cwd || env.CLAUDE_PROJECT_DIR, root);
  return loadConfig({ cwd: payload.cwd, env }).enabled;
}

async function main(mode = process.argv[2], options = {}) {
  const payload = parseJson(options.stdin !== undefined ? options.stdin : readStdin(), {});
  const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  if (!gateEnabled(payload, options)) { out({}); return 0; }
  try {
    if (mode === 'pre' && REPLY_TOOLS.has(payload.tool_name)) {
      const r = evaluateReply(payload.tool_name, payload.tool_input || {}, payload, options);
      out(r.deny ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.reason } } : {});
    } else if (mode === 'stop' && payload.stop_hook_active !== true) {
      const manual = findManualStep(lastAssistantText(payload.transcript_path));
      out(manual ? { decision: 'block', reason: `ThumbGate anti-babysitting: your last reply hands the person a manual step ("${manual}"). Do it yourself or say in one line what blocks it.` } : {});
    } else out({});
  } catch (err) {
    process.stderr.write(`reply-discipline-gates: ${err && err.message}\n`);
    out({});
  }
  return 0;
}

module.exports = {
  REPLY_TOOLS,
  MANUAL_STEP_PATTERNS,
  loadConfig,
  gateEnabled,
  findManualStep,
  findUnbasedStateClaim,
  replyTextFromInput,
  currentTurnEvidence,
  recentAuditEvidence,
  evaluateReply,
  lastAssistantText,
  main,
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}
