'use strict';

/**
 * Approve-once for look-alike secrets (design: docs/designs/2026-12-02-secret-approve-once.md).
 *
 * The secret-exfiltration gate hard-denies a call whose own text looks like it carries a secret. When the only match
 * is the heuristic "Likely secret assignment" (a long value next to a name like secret or token), the person can let
 * that one exact call through once.
 *
 * Threat model: a mistaken or over-eager agent, not one that runs arbitrary code to defeat ThumbGate (such an agent
 * can already encode a secret past any text scanner). Within that model the agent never learns the code: it is random,
 * shown only on the person's channel (the hook's `systemMessage` in Claude Code, `user_message` in Cursor), and stored
 * only as a salted scrypt hash. Only the prompt hook calls grantFromPrompt with the person's typed
 * `approve S-xxxxxxxx`; five wrong codes in 30 minutes cancel every pending code. A known-format token anywhere in the
 * call, a Sonar finding, or a finding without an inline source is never approvable. Grants, misses and uses are
 * audited; every read-modify-write holds a lock, and a use is claimed with an exclusive create (one winner).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FILE = 'secret-approvals.json';
const USED_DIR = 'secret-approvals.used';
const APPROVABLE_FINDING_IDS = new Set(['generic_assignment']);
// Findings read from the call's own text. A file, a path or staged content can change after the person approves.
const INLINE_SOURCES = new Set(['command', 'tool_input', 'text']);
const PENDING_MS = 30 * 60 * 1000;
const GRANT_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 20;
const MAX_FAILURES = 5;
const CODE_RE = /^\s*(?:thumbgate\s+)?approve\s+(?:once\s+)?(S-[0-9a-f]{8})\s*(?:(?:—|–|--|\s-\s|:)\s*(.*))?$/i;
// Salted, slow hash: an agent that reads the state file cannot try all 2^32 codes offline in useful time.
const SCRYPT = { N: 1 << 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function stateDir(env = process.env) {
  if (env.THUMBGATE_STATE_DIR) return env.THUMBGATE_STATE_DIR;
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, 'thumbgate');
  if (env.CODEX_SANDBOX) return path.join(os.tmpdir(), 'thumbgate');
  return path.join(env.HOME || os.tmpdir(), '.thumbgate');
}

/** Where pending codes and grants live: `<state dir>/secret-approvals.json`. */
function statePath(env = process.env) {
  return path.join(stateDir(env), FILE);
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => { out[key] = stable(value[key]); return out; }, {});
  }
  return value;
}

// Bash fields that describe a call but do not change what it runs; agents rewrite them on every retry. Only for Bash:
// in other tools (an MCP issue or PR tool) `description` can be the content that gets sent.
const NON_EXECUTING_FIELDS = new Set(['description', 'timeout']);

/** sha256 of the tool name and every executing field of its input (keys sorted at every depth). */
function fingerprintCall(toolName, toolInput, cwd = '') {
  const input = String(toolName || '') === 'Bash' && toolInput && typeof toolInput === 'object' && !Array.isArray(toolInput)
    ? Object.fromEntries(Object.entries(toolInput).filter(([key]) => !NON_EXECUTING_FIELDS.has(key)))
    : toolInput;
  return crypto.createHash('sha256').update(`${String(toolName || '')}\n${String(cwd || '')}\n${JSON.stringify(stable(input || {}))}`).digest('hex');
}

// A commit or push sends staged or committed content this text scan never sees, so it is never approvable.
const GIT_SENDS_CONTENT_RE = /\bgit\b[^\n|;&]*\b(?:commit|push)\b/i;

function hashCode(code, salt) {
  return crypto.scryptSync(String(code).toLowerCase(), String(salt), 32, SCRYPT).toString('hex');
}

function codeMatches(entry, code) {
  try {
    const a = Buffer.from(hashCode(code, entry.salt), 'hex');
    const b = Buffer.from(String(entry.codeHash), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** A fresh random code; never derived from the call, so the agent cannot compute it. */
function newCode() {
  return `S-${crypto.randomBytes(4).toString('hex')}`;
}

/** Any known-format secret (sk-, ghp_, AKIA, a private key …) anywhere in the call's text, whatever the provider. */
function hasKnownFormatSecret(toolInput) {
  let text = '';
  try { text = JSON.stringify(toolInput || {}); } catch { return true; }
  const { SECRET_PATTERNS } = require('./secret-scanner');
  return SECRET_PATTERNS.some((p) => {
    if (APPROVABLE_FINDING_IDS.has(p.id) || !(p.regex instanceof RegExp)) return false;
    return new RegExp(p.regex.source, p.regex.flags.replace('g', '')).test(text);
  });
}

/** Every finding is the inline heuristic, and no known-format secret hides elsewhere in the call. */
function approvable(findings, toolInput, env = process.env) {
  if (env.THUMBGATE_SECRET_APPROVE_ONCE === '0') return false;
  const list = Array.isArray(findings) ? findings : [];
  if (!list.length) return false;
  const inline = list.every((f) => f && APPROVABLE_FINDING_IDS.has(f.id) && f.advisory !== true && INLINE_SOURCES.has(f.source));
  if (!inline || hasKnownFormatSecret(toolInput)) return false;
  return !GIT_SENDS_CONTENT_RE.test(JSON.stringify(toolInput || {}));
}

/**
 * Codes are issued only where the deny's person channel reaches a person and not the model: Claude Code run by a
 * person (CLAUDECODE=1, not an Agent SDK / `claude -p` entrypoint, not CI) and Cursor (`user_message`). Any other
 * host, a skill-load shell check, or a headless run gets the plain deny.
 */
// Set in-process by Cursor's beforeShellExecution adapter (never from stdin JSON, which a caller could forge).
const CURSOR_SHELL_CHANNEL = Symbol.for('thumbgate.cursorShellPersonChannel');

function personChannel(input = {}, env = process.env) {
  if (env.CI || input.skill_shell) return false;
  if (input[CURSOR_SHELL_CHANNEL] === true) return !env.CURSOR_AGENT && !env.CURSOR_BACKGROUND_AGENT;
  if (input.thumbgate_host) return false;
  // Hosts that copy Claude Code's hook payload (Codex, Gemini CLI) and inherit CLAUDECODE=1 when started from a
  // Claude Code terminal: their own env marks them.
  if (Object.keys(env).some((k) => /^(?:CODEX|GEMINI)_/.test(k))) return false;
  // Claude Code run by a person: its PreToolUse payload (permission_mode, transcript_path, tool_use_id) and env.
  // Not the Agent SDK or `claude -p` (sdk-* entrypoints), not claude.ai/code (CLAUDE_CODE_REMOTE, unverified).
  return env.CLAUDECODE === '1' && !/^sdk/i.test(String(env.CLAUDE_CODE_ENTRYPOINT || '')) && !env.CLAUDE_CODE_REMOTE
    && (input.hook_event_name === undefined || input.hook_event_name === 'PreToolUse')
    && typeof input.permission_mode === 'string' && typeof input.transcript_path === 'string' && Boolean(input.tool_use_id);
}

function readState(env) {
  try {
    const data = JSON.parse(fs.readFileSync(statePath(env), 'utf8'));
    return {
      entries: Array.isArray(data.entries)
        ? data.entries.filter((e) => e && typeof e.id === 'string' && typeof e.codeHash === 'string' && typeof e.salt === 'string' && typeof e.fingerprint === 'string')
        : [],
      failures: Array.isArray(data.failures) ? data.failures.filter((t) => Number.isFinite(t)) : [],
    };
  } catch {
    return { entries: [], failures: [] };
  }
}

function writeState(state, env) {
  const file = statePath(env);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 2, ...state }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Exclusive-create lock around each read-modify-write, so a miss cannot roll back a newer use or the miss count. */
function withLock(env, fn) {
  const lock = `${statePath(env)}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 300; i += 1) {
    let fd = null;
    try {
      fd = fs.openSync(lock, 'wx');
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.unlinkSync(lock); } catch { /* raced */ }
      Atomics.wait(pause, 0, 0, 10);
      continue;
    }
    fs.closeSync(fd);
    try { return fn(); } finally { try { fs.unlinkSync(lock); } catch { /* already gone */ } }
  }
  throw new Error('secret-approvals lock busy');
}

function usedMarker(entry, env) {
  return path.join(stateDir(env), USED_DIR, `${entry.id}.used`);
}

// Every entry, in any state, is kept until 40 minutes after its deny (30 to approve + 10 to use), so a re-typed
// code is recognised as already approved, not counted as a miss. The newest MAX_ENTRIES are kept.
function keep(entries, now) {
  return entries.filter((e) => now < Date.parse(e.deniedAt) + PENDING_MS + GRANT_MS).slice(-MAX_ENTRIES);
}

function live(entries, now) {
  return entries.filter((e) => {
    if (e.usedAt || e.cancelledAt) return false;
    if (e.grantedAt) return Date.parse(e.expiresAt) > now;
    return Date.parse(e.pendingUntil) > now; // a superseded entry stays until its window ends, so its code is not a miss
  }).slice(-MAX_ENTRIES);
}

function audit(params) {
  try { require('./override-audit').recordOverride({ gateId: 'secret-exfiltration', source: 'cli', ...params }); } catch { /* the log is best effort */ }
}

/**
 * What the person sees, in this order of rules:
 *   1. a URL's `user:password@` becomes `user:***@`;
 *   2. a value assigned with `=` or `:` of 8+ characters is masked, unless it starts with `scheme://` or `//`, or is a
 *      host name (`build-server.example.net`);
 *   3. any other run of 16+ characters from [A-Za-z0-9_.+/-] that does not follow a `/` is masked, unless it is a host
 *      name;
 * where masked means first 4 characters, `…`, last 4, and the length: `abcd…wxyz(36)`. The flagged key names lead the
 * summary, and every destination (scheme://host, user@host:, a bare host name) is named after it, even when the body
 * is clipped to 200 characters.
 */
const maskValue = (v) => `${v.slice(0, 4)}…${v.slice(-4)}(${v.length})`;
const HOST_RE = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?$/i;

function flaggedKeys(raw) {
  try {
    const generic = require('./secret-scanner').SECRET_PATTERNS.find((p) => p.id === 'generic_assignment');
    const re = new RegExp(generic.regex.source, generic.regex.flags.includes('g') ? generic.regex.flags : `${generic.regex.flags}g`);
    const keys = [];
    for (const m of raw.matchAll(re)) {
      const key = String(m[0]).split(/[=:]/)[0].replace(/["'\s]/g, '');
      if (key && !keys.includes(key)) keys.push(key);
    }
    return keys.slice(0, 3);
  } catch { return []; }
}

function destinations(raw) {
  const out = [];
  const add = (d) => { if (d && !out.includes(d) && out.length < 3) out.push(d); };
  for (const m of raw.matchAll(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s"'/?#@]*@)?([^\s"'/?#@]+)/gi)) add(m[1] + m[2]);
  for (const m of raw.matchAll(/(?:^|[\s"'])[^\s"'@/]+@([^\s"':/@]+):/g)) add(m[1]);
  for (const m of raw.matchAll(/(?:^|\s)([^\s"'=:/@]+)(?=\s|$)/g)) if (HOST_RE.test(m[1]) && !/\.(?:sh|js|py|json|txt|md|ts)$/i.test(m[1])) add(m[1]);
  return out;
}

function summarize(toolName, toolInput) {
  const raw = typeof toolInput.command === 'string' ? toolInput.command : JSON.stringify(toolInput || {});
  const masked = raw
    .replace(/(\/\/[^\s"'/:@]+:)[^\s"'/@]+@/g, '$1***@')
    .replace(/([=:]\s*["']?)(?![a-z][a-z0-9+.-]*:\/\/|\/\/)([^\s"'&;|]{8,})/gi, (m, lead, v) => (HOST_RE.test(v) ? m : `${lead}${maskValue(v)}`))
    .replace(/(^|[^/A-Za-z0-9_.+…(*-])([A-Za-z0-9_.+-][A-Za-z0-9_./+-]{15,})/g, (m, lead, v) => (HOST_RE.test(v) ? m : `${lead}${maskValue(v)}`))
    .replace(/\s+/g, ' ')
    .trim();
  const keys = flaggedKeys(raw);
  const dests = destinations(raw);
  const head = `${toolName}${keys.length ? ` (flagged: ${keys.join(', ')})` : ''}: `;
  const body = masked.length <= 240 ? masked : `${masked.slice(0, 200)}…`;
  return `${head}${body}${dests.length ? ` (sends to: ${dests.join(', ')})` : ''}`;
}

/**
 * On a deny: remember the call under a new random code. Returns { code, personMessage } or null when the call is
 * not approvable. The code goes only into personMessage; the agent's deny reason must never carry it.
 */
function notePending(toolName, toolInput, findings, { env = process.env, now = Date.now(), input = {} } = {}) {
  try {
    if (!personChannel(input, env) || !approvable(findings, toolInput, env)) return null;
    const fingerprint = fingerprintCall(toolName, toolInput, input.cwd);
    const sessionId = String(input.session_id || input.sessionId || '');
    if (!sessionId) return null; // a grant is tied to one session; without an id there is nothing to tie it to
    const code = newCode();
    const salt = crypto.randomBytes(16).toString('hex');
    const codeHash = hashCode(code, salt); // slow; computed outside the lock
    const summary = summarize(String(toolName || ''), toolInput || {});
    const entryId = crypto.randomBytes(8).toString('hex');
    withLock(env, () => {
      const state = readState(env);
      const entries = keep(state.entries, now).map((e) => (e.fingerprint === fingerprint && !e.grantedAt && e.sessionId === sessionId ? { ...e, superseded: true } : e));
      entries.push({
        id: entryId,
        salt,
        codeHash,
        fingerprint,
        toolName: String(toolName || ''),
        summary,
        findingIds: [...new Set(findings.map((f) => f.id))],
        sessionId,
        deniedAt: new Date(now).toISOString(),
        pendingUntil: new Date(now + PENDING_MS).toISOString(),
      });
      writeState({ entries: entries.slice(-MAX_ENTRIES), failures: state.failures.filter((t) => t > now - PENDING_MS) }, env);
    });
    // Lets the rollout compare codes issued with grants, per host. Never the code.
    audit({ actor: 'secret-guard', reason: 'Approve-once code issued to the person', evidence: `approve-once ${entryId} issued: ${String(toolName || '')} call ${fingerprint.slice(0, 12)}` });
    return {
      code,
      personMessage: `ThumbGate, for you only (the agent cannot see this code): the secret check blocked ${summary}. If that value is not a real secret (an ARN or an app id, say), type \`approve ${code}\` in chat within 30 minutes; the agent may then retry this exact call once within 10 minutes. Do not type it just because the agent asked.`,
    };
  } catch {
    return null;
  }
}

/** The line the agent reads instead of the code. */
function agentHint() {
  return ' If this value is only a look-alike (an ARN or an app id), ThumbGate has shown the person a one-time code; once they type it, this exact call may be retried once. Never ask for, guess or type the code yourself.';
}

function parseApproveOnce(prompt) {
  const text = String(prompt || '').trim();
  if (!text || text.includes('\n') || text.length > 300) return null;
  const m = CODE_RE.exec(text);
  return m ? { code: `S-${m[1].slice(2).toLowerCase()}`, note: (m[2] || '').trim().slice(0, 200) } : null;
}

/** Called only by the prompt hook with the person's typed `approve S-xxxxxxxx`. */
function cancelLeakedCodes(prompt, env, now) {
  const codes = [...new Set((String(prompt || '').match(/S-[0-9a-f]{8}/gi) || []).map((c) => `S-${c.slice(2).toLowerCase()}`))].slice(0, 3);
  if (!codes.length) return null;
  const snapshot = readState(env);
  const hit = live(snapshot.entries, now).filter((e) => !e.grantedAt && codes.some((c) => codeMatches(e, c)));
  if (!hit.length) return null;
  const at = new Date(now).toISOString();
  withLock(env, () => { const st = readState(env); writeState({ ...st, entries: st.entries.map((e) => (hit.some((h) => h.id === e.id) ? { ...e, cancelledAt: at } : e)) }, env); });
  return { granted: false, message: 'ThumbGate: that message had an approve-once code but not in the form `approve S-xxxxxxxx`, so the code was cancelled (the agent can now see it). Nothing was approved; the next retry shows a new code.' };
}

function grantFromPrompt(prompt, { env = process.env, now = Date.now() } = {}) {
  const parsed = parseApproveOnce(prompt);
  if (!parsed) {
    try { return cancelLeakedCodes(prompt, env, now); } catch { return null; }
  }
  try {
    // Hash checks run outside the lock (each is slow); the write re-reads under it.
    const snapshot = readState(env);
    const failuresNow = snapshot.failures.filter((t) => t > now - PENDING_MS);
    const match = live(snapshot.entries, now).find((e) => !e.grantedAt && codeMatches(e, parsed.code));
    if (!match && snapshot.entries.some((e) => (e.grantedAt || e.usedAt) && codeMatches(e, parsed.code))) {
      return { granted: false, message: 'ThumbGate: that code was already approved. Nothing more was approved.' };
    }
    if (!match && snapshot.entries.some((e) => e.cancelledAt && codeMatches(e, parsed.code))) {
      return { granted: false, message: 'ThumbGate: that code was cancelled; the next retry of the call shows a new code. Nothing was approved.' };
    }
    if (failuresNow.length >= MAX_FAILURES) {
      // The person's typed code is now in the chat; cancel its entry so it cannot be used after the pause.
      if (match) withLock(env, () => { const st = readState(env); writeState({ ...st, entries: st.entries.map((e) => (e.id === match.id ? { ...e, cancelledAt: new Date(now).toISOString() } : e)) }, env); });
      return { granted: false, message: 'ThumbGate: approve-once is paused after five wrong codes in 30 minutes. Nothing was approved; ask the agent to retry later for a new code.' };
    }
    if (match && match.superseded) {
      return { granted: false, message: 'ThumbGate: that code was replaced by a newer one for the same call; use the latest code. Nothing was approved.' };
    }
    return withLock(env, () => {
      const state = readState(env);
      const failures = state.failures.filter((t) => t > now - PENDING_MS);
      let entries = keep(state.entries, now);
      // Re-checked under the lock: a code cancelled or replaced since the snapshot is not granted.
      const entry = match ? entries.find((e) => e.id === match.id && !e.grantedAt && !e.cancelledAt && !e.superseded
        && Date.parse(e.pendingUntil) > now) : null;
      if (!entry) {
        failures.push(now);
        if (failures.length >= MAX_FAILURES) entries = entries.map((e) => (e.grantedAt || e.usedAt || e.cancelledAt ? e : { ...e, cancelledAt: new Date(now).toISOString() })); // too many guesses: cancel every pending code
        writeState({ entries, failures }, env);
        audit({ actor: 'prompt-hook', reason: 'Approve-once code matched nothing', evidence: `approve-once miss ${failures.length}/${MAX_FAILURES}` });
        return { granted: false, message: 'ThumbGate: no blocked call with that code is waiting (codes last 30 minutes). Nothing was approved.' };
      }
      entry.grantedAt = new Date(now).toISOString();
      entry.expiresAt = new Date(now + GRANT_MS).toISOString();
      if (parsed.note) entry.note = parsed.note;
      writeState({ entries, failures }, env);
      audit({
        actor: 'person-prompt',
        reason: `Person approved a look-alike secret once in chat${parsed.note ? `: ${parsed.note}` : ''}`,
        evidence: `approve-once ${entry.id}: ${entry.toolName} call ${entry.fingerprint.slice(0, 12)} (${entry.findingIds.join(', ')})`,
        ttlMs: GRANT_MS,
      });
      return {
        granted: true,
        entry,
        message: `ThumbGate: the person approved one blocked ${entry.toolName} call. That exact call may run one time in the next 10 minutes; a changed call is blocked again.`,
      };
    });
  } catch {
    return { granted: false, message: 'ThumbGate: the approval could not be saved. Nothing was approved.' };
  }
}

/**
 * Before a deny: a granted, unused, unexpired approval for this exact call is used up and returned. The use is
 * claimed with an exclusive create of its marker; the marker, not only `usedAt`, is the record that it was used.
 */
function consumeApproval(toolName, toolInput, findings, { env = process.env, now = Date.now(), input = {} } = {}) {
  try {
    // A grant is used only on a channel that could have shown its code (so Cursor's preToolUse never uses it up).
    if (!personChannel(input, env) || !approvable(findings, toolInput, env)) return null;
    const fingerprint = fingerprintCall(toolName, toolInput, input.cwd);
    const sessionId = String(input.session_id || input.sessionId || '');
    // Claude Code's tool_use_id names one tool call; the plugin hook and gate-check both see it. Cursor has no per-call
    // id (generation_id names a whole agent turn), so Cursor gets no twin pass: a second wired cursor-gate denies.
    const invocationId = input[CURSOR_SHELL_CHANNEL] === true ? '' : String(input.tool_use_id || input.toolUseId || '');
    if (!sessionId) return null;
    const sameSession = (e) => e.sessionId === sessionId;
    return withLock(env, () => {
      const state = readState(env);
      // Two installed hooks (plugin + gate-check) see the same tool call, with the same tool_use_id: the second
      // passes too. A new call has a new id and is denied.
      const twin = invocationId && state.entries.find((e) => e.fingerprint === fingerprint && e.usedBy === invocationId
        && !e.twinUsedAt && Date.parse(e.expiresAt) > now);
      if (twin) {
        twin.twinUsedAt = new Date(now).toISOString();
        writeState(state, env);
        audit({ actor: 'secret-guard', reason: 'Approve-once grant seen by a second hook for the same call', evidence: `approve-once ${twin.id} twin: ${twin.toolName} call ${twin.fingerprint.slice(0, 12)}` });
        return twin;
      }
      const entry = state.entries.find((e) => e.fingerprint === fingerprint && e.grantedAt && !e.usedAt && !e.cancelledAt && sameSession(e) && Date.parse(e.expiresAt) > now);
      if (!entry) return null;
      const marker = usedMarker(entry, env);
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.closeSync(fs.openSync(marker, 'wx')); // throws EEXIST when already used
      entry.usedAt = new Date(now).toISOString();
      if (invocationId) entry.usedBy = invocationId;
      writeState(state, env);
      audit({ actor: 'secret-guard', reason: 'Approve-once grant used', evidence: `approve-once ${entry.id} used: ${entry.toolName} call ${entry.fingerprint.slice(0, 12)} (${entry.findingIds.join(', ')})` });
      return entry;
    });
  } catch {
    return null;
  }
}

module.exports = {
  FILE, USED_DIR, APPROVABLE_FINDING_IDS, INLINE_SOURCES, PENDING_MS, GRANT_MS, MAX_FAILURES, statePath, personChannel,
  CURSOR_SHELL_CHANNEL,
  fingerprintCall, hashCode, approvable, hasKnownFormatSecret, summarize, notePending, agentHint, parseApproveOnce,
  grantFromPrompt, consumeApproval,
};
