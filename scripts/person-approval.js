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

// Gate unblock typed in chat: `unblock <gate-id>: <reason>` or `unblock <gate-id> for 2h: <reason>` or `unblock holds`.
// Accepted only as one short line on UserPromptSubmit, so a pasted log never opens a gate and an agent cannot call it.
const UNBLOCK_HOLD_RE = /^\s*(?:thumbgate\s+)?unblock\s+(holds?|thumbs-down(?:-hold)?|send-hold)(?:\s*(?::|\u2014|\u2013|--|\s-\s)\s*(.*))?$/i;
const UNBLOCK_GATE_RE = /^\s*(?:thumbgate\s+)?unblock\s+([a-z0-9][a-z0-9._-]{1,80})(?:\s+for\s+(\d+(?:\.\d+)?\s*(?:m|min|h|hr|d)))?\s*(?::|\u2014|\u2013|--|\s-\s)\s*([^\s:\u2014\u2013-].*)$/i;
const UNBLOCK_MIN_REASON = 12;

/** @returns {{gateId: string, reason: string, ttl?: string}|null} */
function parseUnblock(prompt) {
  const text = String(prompt || '').trim();
  if (!text || text.includes('\n') || text.length > BREAK_GLASS_MAX_PROMPT) return null;
  const holdMatch = UNBLOCK_HOLD_RE.exec(text);
  if (holdMatch) {
    return { gateId: holdMatch[1].toLowerCase(), reason: (holdMatch[2] || '').trim().slice(0, 200) };
  }
  const m = UNBLOCK_GATE_RE.exec(text);
  if (!m) return null;
  const gateId = m[1].trim();
  if (!gateId || gateId.includes('*') || gateId.toLowerCase() === 'secret-path') return null;
  const ttl = m[2] ? m[2].replace(/\s+/g, '') : undefined;
  const reason = m[3].trim().slice(0, 200);
  if (reason.length < UNBLOCK_MIN_REASON) return null;
  return { gateId, reason, ...(ttl ? { ttl } : {}) };
}

function grantUnblockFromPrompt(prompt, { unblockGate, cwd = process.cwd() } = {}) {
  const parsed = parseUnblock(prompt);
  if (!parsed || typeof unblockGate !== 'function') return null;
  const result = unblockGate({
    gateId: parsed.gateId,
    reason: parsed.reason ? `Unblocked by the person in chat: ${parsed.reason}` : 'Released by the person in chat',
    by: 'person',
    ttl: parsed.ttl,
    cwd,
  });
  if (!result || !result.ok) {
    return {
      ok: false,
      refused: Boolean(result && result.refused),
      message: `ThumbGate: could not unblock ${parsed.gateId}: ${(result && result.error) || 'refused'}`,
    };
  }
  if (result.kind === 'holds') {
    return {
      ok: true,
      result,
      message: `ThumbGate: the person released ${result.released || 0} thumbs-down hold(s) in chat. Go ahead.`,
    };
  }
  const until = result.grant && result.grant.expiresAt ? ` until ${String(result.grant.expiresAt).slice(11, 16)} UTC` : '';
  return {
    ok: true,
    result,
    message: `ThumbGate: the person unblocked ${parsed.gateId}${until} in chat. Retry the blocked step now.`,
  };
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
  parseUnblock,
  grantUnblockFromPrompt,
  shellCallerLooksLikeAgent,
  AGENT_ENV_MARKERS,
  BREAK_GLASS_CLI_REFUSAL,
};
