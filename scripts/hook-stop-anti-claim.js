#!/usr/bin/env node
'use strict';

/**
 * Stop hook: anti-claim enforcement.
 *
 * Scans the assistant's most recent turn (assistant text + same-turn tool_use
 * blocks) and blocks the "deployed / live / done / fixed / ready" claim
 * unless that same turn included a proof tool call (curl / grep / test).
 *
 * Why: CLAUDE.md anti-lying directive ("Never claim fix done until
 * committed+pushed. Never claim 'ready' without running e2e.") was
 * aspirational, not enforced. Per CEO 2026-05-13 feedback after a session in
 * which 5+ unverified claims slipped through, this is the harness-level
 * enforcement that ends the recurring trust-burn pattern. ThumbGate-on-
 * ThumbGate dogfood — we are the prevention-rule generator and a perfect
 * customer for our own gate.
 *
 * Wires through .claude/settings.json Stop hooks list. Always exits 0
 * (informational): the goal is to surface a system reminder in the next
 * turn so the agent corrects mid-conversation rather than to hard-block
 * the turn that already happened.
 *
 * Stdin: Claude Code passes the hook payload as JSON on stdin. We read
 * `transcript_path` to locate the JSONL session log and scan the last
 * assistant message.
 *
 * Stdout: any text printed is shown to the agent on the next turn.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  evaluateUniversalClaims,
} = require('./universal-claim-evaluator');
const { evaluateDeployProof } = require('./deploy-proof-gate');
const { evaluateStarterReplyRules } = require('./starter-reply-rules');

// Lie-phrase patterns. These match common "claim of completion" wording
// the agent emits without verification. Word-boundary anchored to avoid
// false positives ("ready-made", "live-streaming", etc).
// "live" and "deployed" are not here: the deploy-proof gate owns them and reads the turn's actions, not the words
// (field report, 4 Dec 2026: "nothing had been deployed" fired this gate).
const CLAIM_PATTERNS = [
  /\b(?:is|are|it'?s)\s+(?:now\s+)?(?:fully\s+)?(?:fixed|resolved|merged|shipped)\b/i,
  /\bproduction[-\s]ready\b/i,
  /\beverything\s+(?:is\s+)?(?:done|working|ready)\b/i,
  /\b(?:github|repo|repository)\s+(?:about|metadata|description|topics?)\b.*\b(?:updated|verified|fixed|match(?:es|ed)?)\b/i,
  /\b(?:about|metadata|description|topics?)\b.*\b(?:updated|verified|fixed|match(?:es|ed)?)\b.*\b(?:github|repo|repository)\b/i,
  // Added 2026-06-11 after a cross-project failure analysis: these completion
  // claims ("all green / stable / verified / race over / tests pass") were
  // asserted without proof and slipped past the original set. The proof-gate
  // below suppresses them whenever the SAME turn ran a verification tool, so a
  // "verified" claim backed by a test/curl/Read stays silent.
  /\b(?:all\s+)?(?:tests?|checks?|ci)\s+(?:are\s+)?(?:now\s+)?passing\b/i,
  /\ball\s+(?:tests?|checks?)\s+pass(?:ed)?\b/i,
  /\bverified\b/i,
  /\bconfirmed\b/i,
  /\b(?:is|are|it'?s|now)\s+stable\b/i,
  /\ball\s+clear\b/i,
  /\bgood\s+to\s+go\b/i,
  /\brace\s+(?:is\s+)?over\b/i,
  /\bno\s+longer\s+racing\b/i,
  // Hedged completion wording: the same unchecked claim in softer words (verification-before-completion idea from
  // obra/superpowers, MIT). The same-turn proof gate below still silences these when a check ran.
  /\bshould\s+(?:now|all)\s+(?:work|pass)\b/i,
  /\bshould\s+be\s+(?:fixed|working|resolved)\b/i,
  /\bprobably\s+(?:fixed|works|working|passes|resolved)\b/i,
  /\b(?:i'?m|i\s+am)\s+(?:fully\s+|totally\s+)?confident\b[^.!?\n]{0,60}?\b(?:works?|working|passes|passing|fixed|resolved|correct|done|ready|complete[d]?)\b/i,
  /\blooks\s+(?:correct|good|right)\s+now\b/i,
];

// Proof-of-verification patterns. If the SAME turn included one of these
// tool calls or shell command tokens, the claim is considered backed and
// the hook stays silent.
const PROOF_PATTERNS = [
  /\bcurl\b/,
  /\bgh\s+pr\s+(?:view|checks|status)\b/,
  /\bgh\s+run\s+view\b/,
  /\bgh\s+api\b/,
  /\bnode\s+--test\b/,
  /\bnpm\s+(?:run\s+)?test\b/,
  /\bnpm\s+pack\b/,
  /\bjest\b/,
  /\bmocha\b/,
  /\bpytest\b/,
  /\bplaywright\b/,
  /\bgrep\b/,
  /\bstripe\b/,
  /\bplaid\b/,
  /\bshopify\b/,
  /\bsquare\b/,
  /\bquickbooks\b/,
  /Read\s*\(/, // Claude Code Read tool call
  /Bash\s*\(/, // Claude Code Bash tool call
];

const COMMERCIAL_CLAIM_SUBJECTS = [
  'money',
  'payment',
  'charge',
  'checkout',
  'revenue',
  'price',
  'pricing',
  'invoice',
  'billing',
  'tax',
  'sales tax',
  'inventory',
  'stock',
  'permission',
  'access',
  'customer facing',
];

const COMMERCIAL_CLAIM_STATES = [
  'correct',
  'accurate',
  'verified',
  'valid',
  'matches',
  'working',
  'fixed',
  'resolved',
  'calculated',
  'configured',
];

const GREEN_CLAIM_PHRASES = [
  'all green',
  'all tests green',
  'all checks green',
  'all the tests green',
  'all the checks green',
  'all tests are green',
  'all checks are green',
];

function normalizeClaimText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsPhrase(normalizedText, phrase) {
  return ` ${normalizedText} `.includes(` ${phrase} `);
}

function findTokenListClaim(text, subjects, states, label) {
  const normalized = normalizeClaimText(text);
  if (!normalized) return null;
  const subject = subjects.find((candidate) => containsPhrase(normalized, candidate));
  const state = states.find((candidate) => containsPhrase(normalized, candidate));
  return subject && state ? `${label}: ${subject} ${state}` : null;
}

function findGreenClaim(text) {
  const normalized = normalizeClaimText(text);
  return GREEN_CLAIM_PHRASES.find((phrase) => containsPhrase(normalized, phrase)) || null;
}

function readLastAssistantTurn(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  let content;
  try {
    content = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  const lines = content.trim().split('\n');
  // Walk backwards to find the last assistant message
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    if (entry.type === 'assistant' && entry.message) {
      return entry.message;
    }
  }
  return null;
}

function extractText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((b) => b && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function extractToolUseSummary(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((b) => b?.type === 'tool_use')
    .map((b) => {
      const name = b.name || 'tool';
      let summary = '';
      if (b.input && typeof b.input === 'object') {
        if (typeof b.input.command === 'string') summary = b.input.command;
        else if (typeof b.input.file_path === 'string') summary = b.input.file_path;
        else if (typeof b.input.query === 'string') summary = b.input.query;
        else summary = JSON.stringify(b.input).slice(0, 200);
      }
      return `${name}: ${summary}`;
    })
    .join('\n');
}

// Calls that check nothing about outside state: planning, and plain local reads (an `ls` is not a check).
const NON_CHECK_TOOLS = new Set(['TodoWrite', 'ExitPlanMode', 'AskUserQuestion', 'EnterPlanMode', 'TaskStop', 'Read', 'Grep', 'Glob', 'LS', 'ToolSearch']);

/** Text and tool calls of the current turn (everything after the person's last prompt), or null. */
function readCurrentTurn(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const { collectTurns } = require('./claim-gate-stop');
    const entries = [];
    for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch { /* torn line */ }
    }
    const turns = collectTurns(entries);
    const last = turns[turns.length - 1];
    if (!last) return null;
    return { text: last.text.join('\n'), calls: last.calls };
  } catch {
    return null;
  }
}

function toolCallsOf(message) {
  if (!message || !Array.isArray(message.content)) return [];
  return message.content.filter((b) => b && b.type === 'tool_use').map((b) => {
    const input = b.input && typeof b.input === 'object' ? b.input : {};
    return { name: b.name || 'tool', summary: String(input.command || input.file_path || input.url || input.path || '').slice(0, 400) };
  });
}

function logClaimDecision(gate, reason, payload) {
  try { require('./block-log').appendBlockLine({ host: 'stop', gate, tool: 'Stop', what: 'reply', reason, cwd: payload && payload.cwd }); } catch { /* logging never blocks */ }
}

/** Audit numeric claims in the reply against tool outputs in the transcript; null when off or on any error. */
function metricGroundingVerdict(text, transcriptPath, env = process.env) {
  try {
    const auditor = require('./metric-grounding-auditor');
    if (!auditor.enabled(env)) return null;
    return auditor.auditMetricGrounding({ text, evidence: auditor.readTranscriptEvidence(transcriptPath) });
  } catch {
    return null;
  }
}

function formatGroundingReminder(ungrounded) {
  try { return require('./metric-grounding-auditor').formatGroundingReminder(ungrounded); } catch { return ''; }
}

function findClaim(rawText) {
  const text = String(rawText || '');
  const commercialClaim = findTokenListClaim(
    text,
    COMMERCIAL_CLAIM_SUBJECTS,
    COMMERCIAL_CLAIM_STATES,
    'commercial truth',
  );
  if (commercialClaim) return commercialClaim;
  const greenClaim = findGreenClaim(text);
  if (greenClaim) return greenClaim;
  for (const p of CLAIM_PATTERNS) {
    const m = firstAssertedMatch(text, p);
    if (m) return m;
  }
  return null;
}

// A word inside quotes or code, a negation ("nothing was fixed", "not verified"), a question or a hypothetical is
// not a claim the reply makes.
const NEGATED_BEFORE = /(?:\b(?:not|never|no|nothing|none|nobody|without|until|before|unless|if|once|when|whether|yet to be|cannot|can't)\b|n['’]t)(?:\s+\S+){0,3}\s*$/i;
const HYPOTHETICAL_BEFORE = /\b(?:will|would|should|could|might|may|must|to)\s+(?:be\s+|get\s+)?(?:\S+\s+)?$/i;
function firstAssertedMatch(text, pattern) {
  const { stripQuoted } = require('./deploy-proof-gate');
  const clean = stripQuoted(text);
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  let m;
  while ((m = re.exec(clean)) !== null) {
    if (m[0] === '') { re.lastIndex += 1; continue; }
    const sentenceStart = Math.max(clean.lastIndexOf('.', m.index), clean.lastIndexOf('\n', m.index), clean.lastIndexOf('!', m.index)) + 1;
    const before = clean.slice(sentenceStart, m.index);
    const afterEnd = clean.slice(m.index).search(/[.!?\n]/);
    const terminator = afterEnd === -1 ? '' : clean[m.index + afterEnd];
    if (NEGATED_BEFORE.test(before) || HYPOTHETICAL_BEFORE.test(before) || terminator === '?') continue;
    return m[0];
  }
  return null;
}

function hasProof(combined) {
  return PROOF_PATTERNS.some((p) => p.test(combined));
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function factualClaimBlock(text, options = {}) {
  try {
    const result = evaluateUniversalClaims(text, {
      cwd: options.cwd,
      configPath: options.configPath,
      feedbackDir: options.feedbackDir,
      failUnconfigured: true,
    });
    if (result.parsedCount === 0) return null;
    if (result.verified) return null;
    const failures = result.checks.filter((check) => !check.passed);
    return {
      decision: 'block',
      reason: `ThumbGate factual-claim gate: ${failures.map((check) => check.message).join('; ')}. Recheck the configured source of truth and restate the observed value, or retract the claim.`,
      verification: {
        verified: false,
        parsedCount: result.parsedCount,
        failures: failures.map((check) => ({
          status: check.status,
          kind: check.kind,
          verifierId: check.verifierId || null,
          expected: check.expected,
          actual: Object.hasOwn(check, 'actual') ? check.actual : null,
        })),
      },
    };
  } catch (error) {
    return {
      decision: 'block',
      reason: `ThumbGate factual-claim gate failed closed: ${error.message}`,
      verification: {
        verified: false,
        parsedCount: null,
        failures: [{ status: 'evaluator_error' }],
      },
    };
  }
}

// A Stop hook's plain stdout (exit 0) is not shown to the model by Claude Code,
// so the soft reminder used to go nowhere. It is now also parked in a small
// per-session file and printed by the next UserPromptSubmit hook
// (`thumbgate hook-auto-capture`), whose stdout Claude Code does add to context.
const PENDING_REMINDER_TTL_MS = 60 * 60 * 1000;

function pendingReminderPath(sessionId, options = {}) {
  const dir = options.dir
    || process.env.THUMBGATE_CLAIM_REMINDER_DIR
    || path.join(require('node:os').tmpdir(), 'thumbgate-claim-reminders');
  const safe = String(sessionId || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120) || 'default';
  return path.join(dir, `${safe}.json`);
}

function writePendingReminder(sessionId, reminder, options = {}) {
  try {
    const file = pendingReminderPath(sessionId, options);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at: Date.now(), reminder }));
    return file;
  } catch {
    return null;
  }
}

/** Reads and deletes the parked reminder for a session. Returns text or ''. */
function takePendingReminder(sessionId, options = {}) {
  const file = pendingReminderPath(sessionId, options);
  try {
    if (!fs.existsSync(file)) return '';
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(file, { force: true });
    const now = options.now || Date.now();
    if (!parsed || typeof parsed.reminder !== 'string') return '';
    if (now - Number(parsed.at || 0) > PENDING_REMINDER_TTL_MS) return '';
    return parsed.reminder;
  } catch {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    return '';
  }
}

function main() {
  const raw = readStdinSync();
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  // Claude Code invokes a blocked Stop hook once more with this marker so the
  // agent can correct its response. Re-blocking the same payload would hit the
  // host's block cap instead of giving the agent a correction turn.
  if (payload.stop_hook_active === true) return;

  const transcriptPath = payload.transcript_path || process.env.CLAUDE_TRANSCRIPT_PATH;
  // The whole turn since the person's last prompt: Claude Code writes each text and tool_use block as its own
  // transcript entry, so the last assistant entry alone never showed the commands this turn ran.
  const turn = readCurrentTurn(transcriptPath);
  const message = turn ? null : readLastAssistantTurn(transcriptPath);
  const text = turn
    ? turn.text
    : (message ? extractText(message) : String(payload.last_assistant_message || process.env.CLAUDE_RESPONSE || ''));
  if (!text.trim()) return; // no assistant response visible; nothing to check
  const calls = turn ? turn.calls : (message ? toolCallsOf(message) : []);

  const factualBlock = factualClaimBlock(text, {
    cwd: payload.cwd || payload.workspace_root || process.cwd(),
    configPath: process.env.THUMBGATE_CLAIM_VERIFIERS_PATH,
  });
  if (factualBlock) {
    process.stdout.write(`${JSON.stringify(factualBlock)}\n`);
    return;
  }

  // Deploy-proof gate: fires only when this turn ran a deploy or push command, no health or status read followed
  // it, and the reply says it is deployed or live. A word alone, a negation or a quote never fires it.
  const deployBlock = evaluateDeployProof(text, {
    cwd: payload.cwd || payload.workspace_root || process.cwd(),
    calls,
  });
  if (deployBlock) {
    logClaimDecision(deployBlock.gate, deployBlock.reason, payload);
    process.stdout.write(`${JSON.stringify(deployBlock)}\n`);
    return;
  }

  // Starter reply rules (soft): a score reached by loosening the rubric, asking what we work on without reading, an
  // outside action claimed without a receipt.
  const starter = evaluateStarterReplyRules(text, calls);
  const starterRules = starter.length
    ? ['⚠️ ThumbGate starter rules:', ...starter.map((line) => `   ${line}`)].join('\n')
    : '';

  // Metric auditor (Model Specializer idea): every reported number must appear in real tool output.
  const grounding = metricGroundingVerdict(text, transcriptPath);
  if (grounding && grounding.ungrounded.length && process.env.THUMBGATE_STRICT_ENFORCEMENT === '1') {
    const reason = `${formatGroundingReminder(grounding.ungrounded)} (strict: run the check and quote its output before ending the turn)`;
    logClaimDecision('metric-grounding', reason, payload);
    process.stdout.write(JSON.stringify({ decision: 'block', reason }) + '\n');
    return;
  }
  const starterReminder = [starterRules, grounding ? formatGroundingReminder(grounding.ungrounded) : ''].filter(Boolean).join('\n');

  // Completion claims ("fixed", "verified", "all green") only count in a turn that ran no command at all.
  const ranCommand = calls.some((call) => !NON_CHECK_TOOLS.has(call.name));
  const claim = ranCommand ? null : findClaim(text);
  if (!claim) {
    // No completion claim to check: the starter reminder, if any, is all there is to say.
    if (starterReminder) {
      writePendingReminder(payload.session_id, starterReminder);
      process.stdout.write(starterReminder + '\n');
    }
    return;
  }

  // Strict mode (THUMBGATE_STRICT_ENFORCEMENT=1): hard-block the stop. Emit a
  // Stop-hook block decision so Claude Code does NOT end the turn — the agent
  // must run the verification (or retract) before it can stop. Default mode
  // stays soft (a reminder for the next turn) so we don't break existing wiring.
  if (process.env.THUMBGATE_STRICT_ENFORCEMENT === '1') {
    const reason = `ThumbGate anti-claim gate (strict): you claimed completion ("${claim}") without a proof tool call in the same message. Run the verification (curl / grep / test / Read) and restate with the proof, or retract — do not end the turn on an unverified claim.`;
    process.stdout.write(JSON.stringify({ decision: 'block', reason }) + '\n');
    return;
  }

  // Default (soft): surface a system reminder for the NEXT turn. Do not hard-block.
  const reminder = [
    '⚠️ ThumbGate anti-claim gate: previous turn claimed completion',
    `   ("${claim}") in a turn that ran no command or check.`,
    '   Per CLAUDE.md anti-lying: never claim "done / live / deployed / fixed /',
    '   verified / all green / stable" or commercial truth (money / tax / inventory /',
    '   permissions / customer-facing state) without curl / grep / test / source-of-truth output in the SAME turn.',
    '   If the work really is verified, re-state the claim with the proof.',
    '   If not, retract and run the verification before re-asserting.',
  ].join('\n');
  const combined = starterReminder ? `${reminder}\n${starterReminder}` : reminder;
  writePendingReminder(payload.session_id, combined);
  process.stdout.write(combined + '\n');
}

// Path-resolve check instead of `require.main === module`. SonarCloud's
// strict type inference (rule S3403) flags the === form as always-false
// in CommonJS, and CLAUDE.md "Hard-Won Lessons" pins the path-based form
// as the portable fix (incident 2026-04-21 / PR #1115). Resolve BOTH sides
// so the comparison is between two normalized absolute paths.
if (path.resolve(process.argv[1] || '') === path.resolve(__filename)) {
  try {
    main();
  } catch {
    // never crash the agent
  }
}

module.exports = {
  CLAIM_PATTERNS,
  PROOF_PATTERNS,
  findClaim,
  hasProof,
  extractText,
  extractToolUseSummary,
  readCurrentTurn,
  factualClaimBlock,
  metricGroundingVerdict,
  main,
  pendingReminderPath,
  takePendingReminder,
  writePendingReminder,
};
