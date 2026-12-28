'use strict';

/**
 * The person's own approval for a protected-file change, typed in chat: `approve .claude/settings.json` or
 * `approve src/billing/*.js, config/gates/*.json — rotating the key`. Only the prompt hook calls this, so only the
 * person can grant it. The approve_protected_action MCP tool stays an agent tool, and Claude Code's auto mode rightly
 * refuses an agent approving its own protected edit (2026-11-30 field report), so this is the unlock that works there.
 */
const APPROVE_RE = /^\s*(?:thumbgate\s+)?approve\s+(?:protected\s+)?(?:(?:edits?|changes?)\s+(?:to|of|in)\s+)?(.+?)\s*(?:(?:—|–|--|\s-\s|:)\s*(.*))?$/i;
const PATHLIKE_RE = /^(?:~\/|\.{0,2}\/)?[\w.*?\-[\]{}@+]+(?:\/[\w.*?\-[\]{}@+]+)*\/?$/;
const MAX_GLOBS = 8;
const PERSON_APPROVAL_TTL_MS = 60 * 60 * 1000;

/** @returns {{pathGlobs: string[], note: string}|null} */
function parseApproval(prompt) {
  const text = String(prompt || '').trim();
  if (!text || text.includes('\n') || text.length > 400) return null;
  const m = APPROVE_RE.exec(text);
  if (!m) return null;
  const globs = m[1].split(/\s*,\s*|\s+and\s+/).map((g) => g.trim().replace(/^[`'"]|[`'"]$/g, '')).filter(Boolean);
  if (!globs.length || globs.length > MAX_GLOBS) return null;
  // Each target must look like a path (has a / . or *), so "approve it" or "approve the plan" grants nothing.
  if (!globs.every((g) => PATHLIKE_RE.test(g) && /[./*]/.test(g) && !g.split('/').includes('..'))) return null;
  // Never a blanket grant, judged after the same normalization the gate applies (`./**` is `**`).
  const normalized = globs.map((g) => g.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, ''));
  if (normalized.some((g) => !g || /^[*/]+$/.test(g))) return null;
  return { pathGlobs: globs, note: (m[2] || '').trim().slice(0, 200) };
}

function grantFromPrompt(prompt, { approveProtectedAction, now = Date.now() } = {}) {
  const parsed = parseApproval(prompt);
  if (!parsed || typeof approveProtectedAction !== 'function') return null;
  const entry = approveProtectedAction({
    pathGlobs: parsed.pathGlobs,
    reason: `Approved by the person in chat${parsed.note ? `: ${parsed.note}` : ''}`,
    evidence: `person-prompt: ${String(prompt).trim().slice(0, 200)}`,
    ttlMs: PERSON_APPROVAL_TTL_MS,
    source: 'person',
  });
  const until = new Date((entry && entry.expiresAt) || now + PERSON_APPROVAL_TTL_MS);
  return {
    entry,
    message: `ThumbGate: the person approved protected edits to ${parsed.pathGlobs.join(', ')} until ${until.toISOString().slice(11, 16)} UTC. Go ahead with that change only.`,
  };
}

// Break glass typed in chat: `break glass: <reason>`. Accepted only as one short line with a real reason, so a pasted
// log that merely contains the words opens nothing. Separator: `:`, `--`, an em or en dash (spaces optional), or a lone `-`
// with a space on both sides; the reason may not start with a separator character.
const BREAK_GLASS_RE = /^\s*(?:thumbgate\s+)?break[\s-]?glass(?:\s*(?::|\u2014|\u2013|--)\s*|\s+-\s+)([^\s:\u2014\u2013-].*)$/i;
const BREAK_GLASS_MAX_PROMPT = 400;
const BREAK_GLASS_MIN_REASON = 3;

/** @returns {{reason: string}|null} */
function parseBreakGlass(prompt) {
  const text = String(prompt || '').trim();
  if (!text || text.includes('\n') || text.length > BREAK_GLASS_MAX_PROMPT) return null;
  const m = BREAK_GLASS_RE.exec(text);
  if (!m) return null;
  const reason = m[1].trim();
  if (reason.replace(/\s/g, '').length < BREAK_GLASS_MIN_REASON) return null;
  return { reason };
}

function grantBreakGlassFromPrompt(prompt, { breakGlassEmergency, now = Date.now() } = {}) {
  const parsed = parseBreakGlass(prompt);
  if (!parsed || typeof breakGlassEmergency !== 'function') return null;
  const entry = breakGlassEmergency({ reason: `Opened by the person in chat: ${parsed.reason}`, actor: 'person' });
  const until = new Date((entry && entry.expiresAt) || now + 5 * 60 * 1000);
  return {
    entry,
    message: `ThumbGate: break glass is open until ${until.toISOString().slice(11, 16)} UTC. Hook-settings edits and PR checks are allowed; gate config and learned-rule files stay protected. Not lifted: a hold from a thumbs-down (clear it with \`npx thumbgate holds release\`).`,
  };
}

// Admin override typed in chat, in plain words: "admin override, go ahead", "override tg-sec-config-write for 2h: strict hook",
// "unblock it". Only the prompt hook calls this, from Claude Code's JSON UserPromptSubmit payload, so only the person can grant it.
// It is short on purpose: one line, no question, and a bare "override" counts only when nothing else is in the sentence, so a
// coding instruction such as "override the timeout in config.js" grants nothing.
const OVERRIDE_MAX_PROMPT = 300;
const OVERRIDE_FILLER = '(?:(?:ok(?:ay)?|yes|yep|yeah|sure|please|thanks?|go ahead(?: and)?|just|now|then|you can|you may|i authorize you to|i approve|approved|do (?:the|an?)|make the|run the|use the)[,.!:;\\s]+)*';
const OVERRIDE_RE = new RegExp(`^\\s*${OVERRIDE_FILLER}(?:an?\\s+|the\\s+)?(admin(?:istrator)?\\s+)?(?:override|unblock)\\b(.*)$`, 'i');
const OVERRIDE_TTL_RE = /\bfor\s+(\d+(?:\.\d+)?)\s*(minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i;
const OVERRIDE_GATE_RE = /\b([a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+)\b/gi;
const OVERRIDE_ACK = new Set([
  'it', 'that', 'this', 'the', 'block', 'blocks', 'blocked', 'blocking', 'gate', 'gates',
  'all', 'please', 'go', 'ahead', 'now', 'and', 'retry', 'then', 'thanks', 'thank', 'you',
  'ok', 'okay', 'so', 'on', 'again', 'rule', 'rules', 'one', 'of', 'those', 'these',
]);
const OVERRIDE_ADMIN_ACK = new Set([
  ...OVERRIDE_ACK,
  'everything', 'remove', 'clear', 'lift', 'continue', 'proceed', 'resume', 'for', 'me',
  'here', 'do', 'an', 'a', 'just', 'right', 'run', 'allow', 'let', 'move', 'forward',
  'check', 'checks', 'unblock', 'override',
]);
const OVERRIDE_INLINE_CANONICAL_RE = /\badmin(?:istrator)?\s+override[\s,!.;:—–-]+go\s+ahead\b/i;
// Reject inline canonical override matches when quoted/backticked, when preceded by an explicit thumb,
// or when the prompt starts with a meta-documentation/testing verb targeting the override phrase itself
// (while still allowing ordinary task instructions like "Copy the file — admin override, go ahead").
const OVERRIDE_META_OR_THUMB_RE = /(?:["'`]\s*admin(?:istrator)?\s+override\b|^\s*(?:thumbs?\s*(?:up|down)|👍|👎|:[+-]1:|[+-]1\b)|^\s*(?:please\s+)?(?:add\s+(?:a\s+)?tests?\s+for|write\s+(?:a\s+)?tests?\s+for|test\s+(?:the\s+)?(?:phrase|message|override)|document|explain|describe)\b)/i;
// Do NOT match "holds" or arbitrary sentences mentioning "admin override" (e.g. "thumbs down, admin override is broken"
// or "Add a test for admin override"): only emit a hint on anchored override/unblock/remove-block commands.
const OVERRIDE_ATTEMPT_HINT_RE = /^\s*(?:(?:ok(?:ay)?|yes|yep|yeah|sure|please|thanks?|go\s+ahead(?:\s+and)?|just|now|then|you\s+can|you\s+may|i\s+authorize\s+you\s+to|i\s+approve|approved|do\s+(?:the|an?)|make\s+the|run\s+the|use\s+the|thumbgate)[,.!:;\s]+)*(?:(?:an?\s+|the\s+)?admin(?:istrator)?\s+override\b|(?:remove|clear|lift)\s+(?:all\s+(?:the\s+)?|the\s+|this\s+|that\s+)?(?:blocks?|gates?)(?:\s+(?:please|now|and\s+retry))?\s*[.!]?\s*$)/i;
const OVERRIDE_WITHHELD_RE = /\b(?:not|never|no|don'?t|do\s+not|dont|stop|cancel|revoke|wait|later|unless|until|if|only\s+(?:after|if|when)|after\s+i|once\s+i|when\s+i|before\s+i)\b/i;
const OVERRIDE_DEFAULT_TTL_MS = 60 * 60 * 1000;
const OVERRIDE_RECENT_MS = 60 * 60 * 1000;
const OVERRIDE_RECENT_MINUTES = Math.round(OVERRIDE_RECENT_MS / 60_000);
const OVERRIDE_BURST_MS = 2 * 60 * 1000;

/** @returns {{admin: boolean, gate: string|null, ttlMs: number, reason: string, explicit: boolean}|null} */
function parseOverride(prompt, { knownGates = [] } = {}) {
  const text = String(prompt || '').trim();
  if (!text || text.includes('\n') || text.length > OVERRIDE_MAX_PROMPT || text.includes('?')) return null;
  const m = OVERRIDE_RE.exec(text);
  if (!m) {
    // Allow the one canonical phrase ("admin override, go ahead") anywhere in a single-line human message,
    // as long as the message does not negate/defer it, target a send-gate hold release, quote/discuss it as code/docs, or start with a thumb.
    if (OVERRIDE_INLINE_CANONICAL_RE.test(text) && !OVERRIDE_WITHHELD_RE.test(text) && !/\bholds?\b/i.test(text) && !OVERRIDE_META_OR_THUMB_RE.test(text)) {
      return { admin: true, gate: null, ttlMs: OVERRIDE_DEFAULT_TTL_MS, reason: '', explicit: false };
    }
    return null;
  }
  // A refusal, a condition or a deferral anywhere in the prompt (including after a dash/colon) withholds authorization.
  if (OVERRIDE_WITHHELD_RE.test(text)) return null;
  let rest = m[2] || '';
  const admin = Boolean(m[1]);
  let reason = '';
  const sep = /\s*(?::|—|–|--|\s-\s)\s*/.exec(rest);
  if (sep) { reason = rest.slice(sep.index + sep[0].length).trim().slice(0, 200); rest = rest.slice(0, sep.index); }
  let ttlMs = OVERRIDE_DEFAULT_TTL_MS;
  const ttl = OVERRIDE_TTL_RE.exec(rest);
  if (ttl) {
    const unit = ttl[2].toLowerCase()[0];
    ttlMs = Math.round(Number(ttl[1]) * (unit === 'm' ? 60_000 : unit === 'd' ? 86_400_000 : 3_600_000));
    rest = rest.replace(ttl[0], ' ');
  }
  const known = new Set(knownGates.map((g) => String(g).toLowerCase()));
  const canonical = new Map(knownGates.map((g) => [String(g).toLowerCase(), String(g)]));
  let gate = null;
  let unknownGate = null;
  for (const hit of rest.matchAll(OVERRIDE_GATE_RE)) {
    const id = hit[1];
    // Security-baseline gates (tg-sec-*) are enforced by security-baseline.js, not the gate config, so they are known by shape.
    if (known.has(id.toLowerCase()) || /^tg-sec-[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(id)) { gate = canonical.get(id.toLowerCase()) || id.toLowerCase(); rest = rest.replace(hit[0], ' '); break; }
    if (!unknownGate && /^tg-/i.test(id)) unknownGate = id;
  }
  // A named gate that does not exist is refused, never read as "override whatever just blocked".
  if (!gate && unknownGate) return { admin, gate: null, unknownGate, ttlMs, reason, explicit: true };
  // Leave hold-release prompts ("admin override -- clear all holds") to send-gate.js applyThumbHold.
  if (!gate && /\bholds?\b/i.test(text)) return null;
  const words = rest.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const ackSet = admin ? OVERRIDE_ADMIN_ACK : OVERRIDE_ACK;
  const plain = words.every((w) => ackSet.has(w));
  // Accepted: "admin override" followed only by OVERRIDE_ADMIN_ACK words (or an explicit ": reason" separator),
  // a named known gate, a bare override with OVERRIDE_ACK words only, or the canonical "admin override, go ahead" phrase without holds/negation.
  if (!admin && !gate && !plain) return null;
  if (admin && !gate && !plain && words.some((w) => !ackSet.has(w)) && !sep) {
    if (OVERRIDE_INLINE_CANONICAL_RE.test(text) && !OVERRIDE_WITHHELD_RE.test(text) && !/\bholds?\b/i.test(text) && !OVERRIDE_META_OR_THUMB_RE.test(text)) {
      return { admin: true, gate: null, ttlMs, reason, explicit: false };
    }
    // "admin override" followed by unrelated words is a sentence about something else.
    return null;
  }
  return { admin, gate, ttlMs, reason, explicit: Boolean(gate) };
}

/**
 * @param {string} prompt
 * @param {{unblockGate: Function, recentBlocks: Function, knownGates: Function, now?: number}} deps
 * @returns {{granted: object[], refused: object[], message: string}|null}
 */
function grantOverrideFromPrompt(prompt, { disableRule, recentBlocks, knownGates, sessionId = '', now = Date.now() } = {}) {
  if (typeof disableRule !== 'function') return null;
  const parsed = parseOverride(prompt, { knownGates: typeof knownGates === 'function' ? knownGates() : [] });
  if (!parsed) {
    const text = String(prompt || '').trim();
    if (
      text
      && !text.includes('\n')
      && text.length <= OVERRIDE_MAX_PROMPT
      && !text.includes('?')
      && !/\bholds?\b/i.test(text)
      && !OVERRIDE_WITHHELD_RE.test(text)
      && !OVERRIDE_INLINE_CANONICAL_RE.test(text)
      && OVERRIDE_ATTEMPT_HINT_RE.test(text)
    ) {
      return {
        granted: [],
        refused: [],
        hintOnly: true,
        message: 'ThumbGate: to override the most recent block, type "admin override, go ahead" in chat (or "override <gate-id> for 1h: <reason>").',
      };
    }
    return null;
  }
  if (parsed.unknownGate) {
    return { granted: [], refused: [], message: `ThumbGate: no gate named ${parsed.unknownGate}, so nothing was overridden. Name an existing gate, or say "admin override" right after a block.` };
  }
  let gates = [];
  let oldestVisibleBlock = null;
  if (parsed.gate) gates = [parsed.gate];
  else {
    // The gate(s) that just blocked: the newest block, plus any other gate that fired within two minutes of it.
    const allBlocks = (typeof recentBlocks === 'function' ? recentBlocks() : [])
      .map((b) => ({ gate: String((b && b.gate) || ''), session: String((b && b.session) || ''), at: Date.parse(b && b.at) }))
      .filter((b) => b.gate && Number.isFinite(b.at))
      .sort((a, b) => b.at - a.at);
    // Prefer blocks from this session; if PreToolUse did not receive a session_id (b.session === ''), fall back to
    // sessionless blocks, while NEVER borrowing a block recorded for another non-empty session (Finding 2).
    const visibleAll = sessionId
      ? (allBlocks.some((b) => b.session === sessionId) ? allBlocks.filter((b) => b.session === sessionId) : allBlocks.filter((b) => !b.session))
      : allBlocks;
    const recent = visibleAll.filter((b) => now - b.at <= OVERRIDE_RECENT_MS);
    if (recent.length) gates = [...new Set(recent.filter((b) => recent[0].at - b.at <= OVERRIDE_BURST_MS).map((b) => b.gate))].slice(0, 5);
    else if (visibleAll.length) oldestVisibleBlock = visibleAll[0];
  }
  if (!gates.length) {
    if (oldestVisibleBlock) {
      const ageMin = Math.max(OVERRIDE_RECENT_MINUTES + 1, Math.round((now - oldestVisibleBlock.at) / 60_000));
      return {
        granted: [],
        refused: [],
        message: `ThumbGate: no recent block in the last ${OVERRIDE_RECENT_MINUTES} minutes to override (most recent was ${oldestVisibleBlock.gate} ${ageMin}m ago). Name the gate to override it anytime: \`override ${oldestVisibleBlock.gate} for 1h: <reason>\`.`,
      };
    }
    return {
      granted: [],
      refused: [],
      message: `ThumbGate: no recent block in the last ${OVERRIDE_RECENT_MINUTES} minutes to override. Name the gate to override it anytime, for example \`override <gate> for 1h: <reason>\`.`,
    };
  }
  const reason = `Authorized by the person in chat${parsed.reason ? `: ${parsed.reason}` : ' (admin override)'}`;
  const granted = [];
  const refused = [];
  for (const gateId of gates) {
    const r = disableRule({ gateId, reason, source: 'person-chat', ttlMs: parsed.ttlMs, now });
    if (r && r.ok && r.disabled) granted.push({ gateId, expiresAt: r.disabled.expiresAt });
    else refused.push({ gateId, error: String((r && r.error) || 'refused').split('\n')[0].slice(0, 200) });
  }
  const parts = [];
  if (granted.length) parts.push(`the person authorized an admin override in chat for ${granted.map((g) => `${g.gateId} until ${String(g.expiresAt || '').slice(11, 16)} UTC`).join(', ')}. Retry the blocked call now; it is audit-logged.`);
  if (refused.length) parts.push(`${refused.map((g) => g.gateId).join(', ')} cannot be overridden (a hard block: catastrophic commands, secrets, or ThumbGate's own protection). Change the command instead.`);
  return { granted, refused, message: `ThumbGate: ${parts.join(' ')}` };
}

// Environment variables an agent runtime sets for the processes it starts. A person's own terminal normally has none.
const AGENT_ENV_MARKERS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CURSOR_AGENT', 'GEMINI_CLI'];

/**
 * True when a shell caller does not look like the person's own terminal: stdin or stdout is not a TTY, or an agent
 * runtime marker is set. Friction and an audit signal, not authentication (a pseudo-terminal defeats it).
 */
function shellCallerLooksLikeAgent(env = process.env, stdin = process.stdin, stdout = process.stdout) {
  if (!(stdin && stdin.isTTY) || !(stdout && stdout.isTTY)) return true;
  return AGENT_ENV_MARKERS.some((name) => String((env || {})[name] || '').trim() !== '');
}

const BREAK_GLASS_CLI_REFUSAL = 'ThumbGate: break glass is for the person. Type `break glass: <reason>` in your chat, or run `npx thumbgate break-glass --reason "..."` in your own terminal.';

module.exports = {
  parseApproval,
  grantFromPrompt,
  PERSON_APPROVAL_TTL_MS,
  parseBreakGlass,
  grantBreakGlassFromPrompt,
  parseOverride,
  grantOverrideFromPrompt,
  shellCallerLooksLikeAgent,
  AGENT_ENV_MARKERS,
  BREAK_GLASS_CLI_REFUSAL,
};
