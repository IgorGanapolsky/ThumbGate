'use strict';

/**
 * admin-override.js — a governed way for the operator to unlock a gate.
 *
 * DESIGN HONESTY
 * --------------
 * An agent running in the operator's shell can already do anything the operator
 * can. So this module does NOT pretend to be a wall that stops a determined
 * agent. Its job is to make every override **loud, attributed, time-boxed, and
 * permanently recorded**. Accountability, not prevention — which is the same
 * thesis the product sells: receipts at the boundary, not a taller fence.
 *
 * Three properties it does enforce, because each one failed in practice:
 *
 *   1. NO BLANKET GRANTS. A grant names exactly one gate. There is no "*".
 *      A blanket override is indistinguishable from turning the product off.
 *   2. ALWAYS EXPIRES. A grant without a deadline becomes permanent by
 *      forgetting, which is how controls die quietly.
 *   3. SELF-PROTECT GATES NEED EXPLICIT ACKNOWLEDGEMENT. Overriding the gates
 *      that protect the enforcement machinery itself is legitimate for an owner
 *      but must never be a side effect of routine work.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { recordOverride } = require('./override-audit');
const { recordAuditEvent } = require('./audit-trail');

/** Grants live beside the other runtime state, not in tracked config. */
function grantStorePath() {
  const base = process.env.THUMBGATE_FEEDBACK_DIR
    || path.join(os.homedir(), '.thumbgate');
  return path.join(base, 'admin-overrides.json');
}

/** Hard ceiling. A grant that outlives the task it was for is a standing hole. */
const MAX_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1h

/**
 * Gates that protect the enforcement mechanism itself. Overriding these is the
 * difference between "unblock my work" and "disable the product", so they
 * require the caller to say so out loud.
 */
const SELF_PROTECT_PREFIXES = Object.freeze([
  'self-protect',
  'never-bypass',
  'branch-protection',
  'secret',
]);

function isSelfProtectGate(gateId) {
  const lower = String(gateId || '').toLowerCase();
  return SELF_PROTECT_PREFIXES.some((p) => lower.includes(p));
}

function readStore() {
  try {
    const raw = fs.readFileSync(grantStorePath(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // absent or corrupt store means "no active grants", never a crash
  }
}

/** Run one read-modify-write of the grant store while holding a lock directory, so two processes cannot overwrite each other. */
function withStoreLock(fn) {
  const lock = `${grantStorePath()}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + 3000;
  let held = false;
  while (!held) {
    try { fs.mkdirSync(lock); held = true; } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10000) fs.rmdirSync(lock); } catch { /* gone already */ }
      if (Date.now() > deadline) throw new Error('admin override store is busy, try again');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch { /* already released */ } }
}

function writeStore(store) {
  const p = grantStorePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // Write-then-rename so a reader never sees a half-written store.
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`);
  fs.renameSync(tmp, p);
}

/**
 * Grant a time-boxed override for exactly one gate.
 *
 * @param {object} params
 * @param {string} params.gateId              exact gate id; wildcards refused
 * @param {string} params.grantedBy           who authorized it (a person)
 * @param {string} params.reason              why — required, non-trivial
 * @param {number} [params.ttlMs]             defaults 1h, capped at 24h
 * @param {boolean} [params.acknowledgeSelfProtect]  required for self-protect gates
 * @returns {{ok: boolean, error?: string, grant?: object}}
 */
function grantOverride(params = {}) {
  const gateId = typeof params.gateId === 'string' ? params.gateId.trim() : '';
  if (!gateId) return { ok: false, error: 'gateId is required' };
  if (gateId === '*' || gateId.includes('*')) {
    return { ok: false, error: 'blanket overrides are refused; name exactly one gate' };
  }
  if (/^tg-sec-mcp-mutating$/i.test(gateId)) {
    return {
      ok: false,
      refused: true,
      error: 'tg-sec-mcp-mutating cannot be overridden globally. Approve the exact MCP call for this session with the printed "thumbgate mcp-approve ..." command.',
    };
  }

  const grantedBy = typeof params.grantedBy === 'string' ? params.grantedBy.trim() : '';
  if (!grantedBy) return { ok: false, error: 'grantedBy is required (name a person)' };

  const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
  // A one-word reason is not a reason. This is the field a reviewer reads later.
  if (reason.length < 12) {
    return { ok: false, error: 'reason must be a real sentence (>= 12 chars)' };
  }

  if (isSelfProtectGate(gateId) && params.acknowledgeSelfProtect !== true) {
    return {
      ok: false,
      error:
        `${gateId} protects the enforcement mechanism itself. `
        + 'Pass acknowledgeSelfProtect: true to override it deliberately.',
    };
  }

  const ttlMs = Math.min(
    Number.isFinite(params.ttlMs) && params.ttlMs > 0 ? params.ttlMs : DEFAULT_TTL_MS,
    MAX_TTL_MS,
  );
  const now = Date.now();
  const grant = {
    gateId,
    grantedBy,
    reason,
    grantedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    ttlMs,
    selfProtect: isSelfProtectGate(gateId),
  };

  withStoreLock(() => {
    const store = readStore();
    store[gateId] = grant;
    writeStore(store);
  });

  // The receipt is the point. A grant that is not recorded did not happen.
  recordOverride({
    gateId,
    source: 'break-glass',
    actor: grantedBy,
    reason,
    evidence: `admin grant, expires ${grant.expiresAt}`
      + (grant.selfProtect ? ' [SELF-PROTECT GATE — acknowledged]' : ''),
    ttlMs,
  });

  return { ok: true, grant };
}

/** True only while an unexpired grant exists for this exact gate. */
function isOverrideActive(gateId) {
  if (!gateId) return false;
  const grant = readStore()[gateId];
  if (!grant || !grant.expiresAt) return false;
  const expiry = Date.parse(grant.expiresAt);
  if (Number.isFinite(expiry) && expiry > Date.now()) return true;
  // The gate re-locks at the deadline because every call re-checks it. Also sweep the stale grant and write the
  // re-lock to the audit log now, instead of leaving it on disk until someone lists overrides.
  try { expireOverrides(); } catch { /* the decision above never depends on the sweep */ }
  return false;
}

/** Active grants only. Expired entries are dropped from the returned view. */
function listActiveOverrides() {
  const store = readStore();
  const now = Date.now();
  return Object.values(store).filter((g) => {
    const expiry = Date.parse(g && g.expiresAt);
    return Number.isFinite(expiry) && expiry > now;
  });
}

/** Remove expired grants from disk. Returns how many were reaped. */
function expireOverrides() {
  const now = Date.now();
  const isExpired = (grant) => {
    const expiry = Date.parse(grant && grant.expiresAt);
    return !Number.isFinite(expiry) || expiry <= now;
  };
  const stale = Object.entries(readStore()).filter(([, grant]) => isExpired(grant));
  if (!stale.length) return 0;
  // Re-read right before writing and drop only the grants that are still expired, so a grant or revoke made by
  // another process since the first read is never overwritten by this sweep's older snapshot.
  const expired = [];
  withStoreLock(() => {
    const store = readStore();
    for (const [gateId] of stale) {
      if (store[gateId] && isExpired(store[gateId])) {
        expired.push({ gateId, grantedBy: store[gateId].grantedBy });
        delete store[gateId];
      }
    }
    if (expired.length) writeStore(store);
  });
  if (!expired.length) return 0;
  for (const e of expired) {
    try {
      // A lifecycle row, not an override: override counters (self-improve, assurance report) only count decision "override".
      recordAuditEvent({
        toolName: 'gate-override-expiry',
        decision: 'override-expired',
        gateId: e.gateId,
        source: 'break-glass',
        message: `override expired, ${e.gateId} is locked again (granted by ${e.grantedBy || 'unknown'})`,
      });
    } catch { /* the audit write is best effort */ }
  }
  return expired.length;
}

/** Revoke a grant early. Recorded, because revocation is also an audit event. */
function revokeOverride(gateId, revokedBy = 'operator') {
  const found = withStoreLock(() => {
    const store = readStore();
    if (!store[gateId]) return false;
    delete store[gateId];
    writeStore(store);
    return true;
  });
  if (!found) return { ok: false, error: 'no such grant' };
  recordOverride({
    gateId,
    source: 'break-glass',
    actor: revokedBy,
    reason: 'grant revoked before expiry',
  });
  return { ok: true };
}

module.exports = {
  grantOverride,
  isOverrideActive,
  listActiveOverrides,
  expireOverrides,
  revokeOverride,
  isSelfProtectGate,
  grantStorePath,
  MAX_TTL_MS,
  DEFAULT_TTL_MS,
  SELF_PROTECT_PREFIXES,
};

const dashboardPage = (() => {
const module = { exports: {} };
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HINT = 'If the person wants to override, they can just say "admin override, go ahead" in chat (or run `thumbgate dashboard --open` and approve in the browser). An agent cannot approve it.';
const ALLOW_ONCE_TTL_MS = 10 * 60 * 1000;
const DISABLE_TTL_MS = 60 * 60 * 1000;
const CONFIRM_WORD = 'APPROVE';
const RECENT_KEEP = 50;
function stateDir(env = process.env) {
return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate');
}
const files = {
recent: (env) => path.join(stateDir(env), 'override-recent-blocks.json'),
once: (env) => path.join(stateDir(env), 'override-allow-once.json'),
disabled: (env) => path.join(stateDir(env), 'override-disabled-rules.json'),
removed: (env) => path.join(stateDir(env), 'override-removed-learned-rules.json'),
};
function readJson(file, fallback) {
try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
const tmp = file + '.' + process.pid + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
fs.renameSync(tmp, file);
}
function sha256(text) {
return crypto.createHash('sha256').update(String(text)).digest('hex');
}
function audit(event) {
try { require('./audit-trail').recordAuditEvent(event); } catch { /* audit is best effort */ }
}
function parseOutput(output) {
try { const p = typeof output === 'string' ? JSON.parse(output) : output; return p && typeof p === 'object' ? p : null; } catch { return null; }
}
function isDeny(parsed) {
if (!parsed) return false;
const hso = parsed.hookSpecificOutput || {};
return parsed.decision === 'block' || hso.permissionDecision === 'deny' || parsed.permission === 'deny';
}
function reasonOf(parsed) {
const hso = (parsed && parsed.hookSpecificOutput) || {};
return String(hso.permissionDecisionReason || parsed.reason || parsed.agent_message || '');
}
function gateOf(parsed, reason) {
const hso = (parsed && parsed.hookSpecificOutput) || {};
return (parsed && (parsed.gate || hso.gate || hso.gateId)) || (/\[GATE:([\w:.-]+)\]/.exec(reason) || [])[1]
|| (/^([a-z][\w-]{2,40}):\s/.exec(reason) || [])[1] || 'deny';
}
function callOf(input = {}) {
const toolInput = input.tool_input || input.toolInput || {};
const text = typeof toolInput === 'string' ? toolInput
: (toolInput.command || toolInput.cmd || toolInput.file_path || toolInput.path || toolInput.url || JSON.stringify(toolInput));
return { tool: String(input.tool_name || input.toolName || ''), command: String(text == null ? '' : text) };
}
function commandKey(tool, command) {
return sha256(String(tool || '') + '\u0000' + String(command || ''));
}
function neverOverridable(gate) {
const id = String(gate || '');
if (/^tg-sec-mcp-mutating$/i.test(id)) return true;
try { if (require('./gates-engine').isNeverUnblockable(id)) return true; } catch { /* fall through to the name check */ }
try { if (isSelfProtectGate(id)) return true; } catch { /* name check below */ }
try { if (require('./security-baseline').isCatastrophicBaselineGate(id)) return true; } catch { /* name check below */ }
return /secret|exfil|canary|self-protect|self-unblock|guard-tamper/i.test(id);
}
function hintForGate(gate) {
const id = String(gate || '').trim();
if (!id || id === 'unknown') return HINT;
return HINT + ' Explicit gate override: `override ' + id + ' for 1h: <reason>`.';
}
function appendHint(parsed, gate) {
const hintText = hintForGate(gate);
const hso = parsed.hookSpecificOutput;
if (hso && typeof hso.permissionDecisionReason === 'string') {
if (!hso.permissionDecisionReason.includes(hintText) && !hso.permissionDecisionReason.includes(HINT)) hso.permissionDecisionReason = hso.permissionDecisionReason.trimEnd() + '\n' + hintText;
} else if (hso && hso.permissionDecision === 'deny') {
hso.permissionDecisionReason = hintText;
}
if (typeof parsed.reason === 'string' && !parsed.reason.includes(hintText) && !parsed.reason.includes(HINT)) {
parsed.reason = parsed.reason.trimEnd() + '\n' + hintText;
}
return parsed;
}
function shownText(command) {
try {
const line = require('./block-log').formatLine({ what: command });
const m = /"([^]*?)" \| why:/.exec(line);
return m ? m[1] : String(command).slice(0, 120);
} catch { return String(command).slice(0, 120); }
}
function redactPreview(text, max = 1200) {
let out = String(text == null ? '' : text);
try { out = require('./secret-scanner').redactText(out); } catch { /* scanner optional */ }
out = out
.replace(/(\s-p)(?=\S)\S+/g, '$1[masked]')
.replace(/\b((?:PGPASSWORD|MYSQL_PWD|[A-Za-z_]*pass(?:word|wd)?|[A-Za-z_]*secret|[A-Za-z_]*token)\s*[=:]\s*)['"]?[^\s'"]+/gi, '$1[masked]')
.replace(/(--pass(?:word)?[=\s]+)\S+/gi, '$1[masked]')
.replace(/(:\/\/[^\s:@/]+:)[^\s@]+@/g, '$1[masked]@')
.replace(/[A-Za-z0-9_+/=-]{24,}/g, (t) => (/^[a-z]+(?:-[a-z]+)+$/.test(t) ? t : `${t.slice(0, 4)}…[masked]`));
if (out.length > max) return `${out.slice(0, max - 1).trimEnd()}…`;
return out;
}
function recordRecentBlock({ tool, command, gate, reason, session }, env) {
const file = files.recent(env);
const list = readJson(file, []);
const key = commandKey(tool, command);
const sess = String(session || '').slice(0, 120);
const next = (Array.isArray(list) ? list : []).filter((b) => b && !(b.key === key && String(b.session || '') === sess));
next.push({ id: key.slice(0, 12), key, tool, command: String(command).slice(0, 4000), shown: shownText(command), gate,
reason: String(reason || '').split('\n')[0].slice(0, 300), at: new Date().toISOString(), session: String(session || '').slice(0, 120) });
writeJson(file, next.slice(-RECENT_KEEP));
}
function readRecentBlocks(env = process.env) {
const list = readJson(files.recent(env), []);
return (Array.isArray(list) ? list : []).slice().reverse();
}
function readOnce(env) {
const list = readJson(files.once(env), []);
return Array.isArray(list) ? list : [];
}
function grantAllowOnce({ blockId, ttlMs = ALLOW_ONCE_TTL_MS, now = Date.now(), env = process.env } = {}) {
const block = readRecentBlocks(env).find((b) => b.id === String(blockId || ''));
if (!block) return { ok: false, error: 'That blocked call is no longer listed. Retry it, then reload this page.' };
if (neverOverridable(block.gate)) return { ok: false, refused: true, error: block.gate + ' is a hard block (catastrophic commands, secrets, killing the guard). It is never overridden. Change the command instead.' };
const ttl = Math.min(Math.max(Number(ttlMs) || ALLOW_ONCE_TTL_MS, 1000), 60 * 60 * 1000);
const grant = { id: crypto.randomBytes(6).toString('hex'), key: block.key, tool: block.tool, shown: block.shown, gate: block.gate,
grantedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttl).toISOString() };
const live = readOnce(env).filter((g) => g && !g.usedAt && Date.parse(g.expiresAt) > now && g.key !== block.key);
live.push(grant);
writeJson(files.once(env), live);
audit({ toolName: 'admin-override-dashboard', decision: 'override', gateId: block.gate, source: 'person-browser', message: 'allow once granted for one exact ' + (block.tool || 'tool') + ' call, expires ' + grant.expiresAt });
return { ok: true, grant };
}
function consumeAllowOnce({ tool, command, now = Date.now(), env = process.env }) {
const file = files.once(env);
if (!fs.existsSync(file)) return null;
const key = commandKey(tool, command);
const list = readOnce(env);
const hit = list.find((g) => g && g.key === key && !g.usedAt && Date.parse(g.expiresAt) > now);
if (!hit) return null;
hit.usedAt = new Date(now).toISOString();
writeJson(file, list);
return hit;
}
function listAllowOnce(env = process.env, now = Date.now()) {
return readOnce(env).filter((g) => g && !g.usedAt && Date.parse(g.expiresAt) > now);
}
function readDisabled(env) {
const data = readJson(files.disabled(env), {});
return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}
function activeDisabled(env = process.env, now = Date.now()) {
const out = {};
for (const [id, d] of Object.entries(readDisabled(env))) if (d && Date.parse(d.expiresAt) > now) out[id] = d;
return out;
}
function isRuleDisabled(gateId, env = process.env, now = Date.now()) {
if (!gateId) return false;
if (!fs.existsSync(files.disabled(env))) return false;
return Boolean(activeDisabled(env, now)[gateId]);
}
function disableRule({ gateId, ttlMs = DISABLE_TTL_MS, now = Date.now(), env = process.env, source = 'person-browser', reason = '' } = {}) {
const id = String(gateId || '').trim();
if (!id || id.includes('*')) return { ok: false, error: 'Name exactly one rule.' };
if (neverOverridable(id)) return { ok: false, refused: true, error: id + ' is a hard block and is never disabled. Change the command instead.' };
const ttl = Math.min(Math.max(Number(ttlMs) || DISABLE_TTL_MS, 60 * 1000), 24 * 3600 * 1000);
const data = activeDisabled(env, now);
data[id] = { gateId: id, disabledAt: new Date(now).toISOString(), expiresAt: new Date(now + ttl).toISOString(), by: source, ...(reason ? { reason: String(reason).slice(0, 300) } : {}) };
writeJson(files.disabled(env), data);
audit({ toolName: 'admin-override-dashboard', decision: 'override', gateId: id, source, message: 'rule disabled until ' + data[id].expiresAt + (reason ? ': ' + String(reason).slice(0, 200) : '') });
return { ok: true, disabled: data[id] };
}
function enableRule({ gateId, env = process.env } = {}) {
const data = readDisabled(env);
if (!data[gateId]) return { ok: false, error: 'That rule is not disabled.' };
delete data[gateId];
writeJson(files.disabled(env), data);
audit({ toolName: 'admin-override-dashboard', decision: 'override-ended', gateId, source: 'person-browser', message: 'rule enabled again' });
return { ok: true };
}
function learnedStorePath(feedbackDir) {
return require('./auto-promote-gates').getAutoGatesPath(feedbackDir ? { feedbackDir } : {});
}
function listLearnedRules(feedbackDir) {
try {
const data = require('./auto-promote-gates').loadAutoGates(feedbackDir ? { feedbackDir } : {});
return (Array.isArray(data.gates) ? data.gates : []).filter(Boolean).map((g) => ({
id: g.id, action: g.action || '', pattern: String(g.pattern || g.context || '').slice(0, 160), disabled: g.disabled === true, hardDeny: g.hardDeny === true,
}));
} catch { return []; }
}
function editLearnedRule(feedbackDir, ruleId, mode, env = process.env) {
const id = String(ruleId || '').trim();
if (!id) return { ok: false, error: 'Name the learned rule.' };
const file = learnedStorePath(feedbackDir);
return require('./file-ledger-lock').withJsonStore(file, write => editLockedRule(file, id, mode, env, write));
}
function editLockedRule(file, id, mode, env, write) {
let data;
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { ok: false, error: 'No learned rules in this project.' }; }
const gates = Array.isArray(data.gates) ? data.gates : [];
const idx = gates.findIndex((g) => g && g.id === id);
if (idx < 0) return { ok: false, error: 'No learned rule with id ' + id + '.' };
if (mode === 'remove') {
const [removed] = gates.splice(idx, 1);
const prev = readJson(files.removed(env), []);
const tomb = Array.isArray(prev) ? prev : [];
tomb.push({ removedAt: new Date().toISOString(), by: 'person-browser', gate: removed });
writeJson(files.removed(env), tomb);
} else if (mode === 'disable') {
gates[idx].disabled = true;
gates[idx].disabledAt = new Date().toISOString();
} else if (mode === 'enable') {
delete gates[idx].disabled;
delete gates[idx].disabledAt;
} else {
return { ok: false, error: 'Unknown learned-rule action.' };
}
data.gates = gates;
write(data);
audit({ toolName: 'admin-override-dashboard', decision: mode === 'enable' ? 'override-ended' : 'override', gateId: id, source: 'person-browser', message: 'learned rule ' + mode + ' by the person in the browser' });
return { ok: true };
}
// An override switches off one baseline rule. Whatever the other baseline rules say about the same call still counts:
// an override for terraform destroy must not release an rm -rf ~ beside it. Null when nothing else objects.
function remainingBaseline(reason, input, env) {
if (!reason.includes('(security baseline; policy pack')) return null; // another gate's block
const verdict = require('./security-baseline').baselineHookOutput(input, { env, withoutGates: Object.keys(activeDisabled(env)) });
return verdict && verdict.output ? JSON.parse(verdict.output) : null;
}
function applyPersonOverrides(output, input = {}, env = process.env) {
try {
const parsed = parseOutput(output);
if (!isDeny(parsed)) return output;
const { tool, command } = callOf(input);
const reason = reasonOf(parsed);
const gate = gateOf(parsed, reason);
const overridable = !neverOverridable(gate);
if (overridable) {
const once = consumeAllowOnce({ tool, command, env });
if (once) {
audit({ toolName: tool || 'tool', decision: 'allow', gateId: gate, source: 'person-browser', message: 'allow once (approved by the person in the override page) used for ' + gate });
return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', additionalContext: 'ThumbGate: the person allowed this exact call once in the override page (' + gate + ').' } });
}
const disabledEntry = activeDisabled(env)[gate];
const rest = disabledEntry && remainingBaseline(reason, input, env);
if (rest) {
const restGate = gateOf(rest, reasonOf(rest));
audit({ toolName: tool || 'tool', decision: isDeny(rest) ? 'deny' : 'ask', gateId: restGate, source: 'person-browser', message: 'still applies while ' + gate + ' is overridden' });
if (!isDeny(rest)) return JSON.stringify(rest);
try { recordRecentBlock({ tool, command, gate: restGate, reason: reasonOf(rest), session: String((input && (input.session_id || input.sessionId)) || '') }, env); } catch { /* listing is best effort */ }
return JSON.stringify(neverOverridable(restGate) ? rest : appendHint(rest, restGate));
}
if (disabledEntry) {
const src = disabledEntry.by || 'person-browser';
const untilStr = disabledEntry.expiresAt ? ' until ' + disabledEntry.expiresAt : '';
audit({ toolName: tool || 'tool', decision: 'warn', gateId: gate, source: src, message: gate + ' is overridden' + untilStr + ' (' + src + '); logged, not blocked' });
const sessId = String((input && (input.session_id || input.sessionId)) || (env && (env.CLAUDE_SESSION_ID || env.THUMBGATE_SESSION_ID)) || '');
let emitWarning = true;
if (sessId) {
  try {
    const dedupe = require('./session-context-dedupe');
    emitWarning = dedupe.markOverrideWarned(sessId, gate, env && env.THUMBGATE_CONTEXT_DEDUPE_DIR ? { dir: env.THUMBGATE_CONTEXT_DEDUPE_DIR } : {});
  } catch { emitWarning = true; }
}
const hso = { hookEventName: 'PreToolUse' };
if (emitWarning) {
  hso.additionalContext = 'ThumbGate warning: ' + gate + ' is overridden' + untilStr + ' (' + src + '); logged, not blocked.';
}
return JSON.stringify({ hookSpecificOutput: hso });
}
}
const recSession = String((input && (input.session_id || input.sessionId)) || (env && (env.CLAUDE_SESSION_ID || env.THUMBGATE_SESSION_ID)) || '');
try { recordRecentBlock({ tool, command, gate, reason, session: recSession }, env); } catch { /* listing is best effort */ }
// Baseline denies are not logged by the engine; record the refusal here, after overrides, so gate-stats counts it.
if (reason.includes('(security baseline')) audit({ toolName: tool || 'tool', decision: 'refused', enforcedDecision: 'deny', gateId: gate, source: 'security-baseline', message: 'refused', cwd: input.cwd, sessionId: recSession || undefined });
return JSON.stringify(overridable ? appendHint(parsed, gate) : parsed);
} catch {
return output; // never change a verdict because the override layer failed
}
}
module.exports = {
HINT, ALLOW_ONCE_TTL_MS, DISABLE_TTL_MS, CONFIRM_WORD,
applyPersonOverrides, grantAllowOnce, consumeAllowOnce, listAllowOnce, readRecentBlocks, redactPreview,
disableRule, enableRule, activeDisabled, isRuleDisabled,
listLearnedRules, editLearnedRule, neverOverridable, commandKey, stateDir,
};
return module.exports;
})();
const dashboardSession = (() => {
const module = { exports: {} };
const { stateDir } = dashboardPage;
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const TOKEN_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const COOKIE = 'tg_override_session';
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const storePath = (env = process.env) => path.join(stateDir(env), 'override-sessions.json');
function read(env) {
try {
const d = JSON.parse(fs.readFileSync(storePath(env), 'utf8'));
return { tokens: Array.isArray(d.tokens) ? d.tokens : [], sessions: Array.isArray(d.sessions) ? d.sessions : [] };
} catch { return { tokens: [], sessions: [] }; }
}
function write(env, d) {
const file = storePath(env);
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
const tmp = file + '.' + process.pid + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', { mode: 0o600 });
fs.renameSync(tmp, file);
}
function prune(d, now) {
d.tokens = d.tokens.filter((t) => t && !t.usedAt && Date.parse(t.expiresAt) > now);
d.sessions = d.sessions.filter((s) => s && Date.parse(s.expiresAt) > now);
return d;
}
function issueLaunchToken({ env = process.env, now = Date.now() } = {}) {
const token = crypto.randomBytes(32).toString('base64url');
const d = prune(read(env), now);
d.tokens.push({ hash: hash(token), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + TOKEN_TTL_MS).toISOString() });
write(env, d);
return token;
}
function redeemLaunchToken(token, { env = process.env, now = Date.now() } = {}) {
if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(token)) return null;
const d = read(env);
const h = hash(token);
const hit = d.tokens.find((t) => t && t.hash === h && !t.usedAt && Date.parse(t.expiresAt) > now);
if (!hit) return null;
hit.usedAt = new Date(now).toISOString();
const secret = crypto.randomBytes(32).toString('base64url');
d.sessions.push({ hash: hash(secret), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + SESSION_TTL_MS).toISOString() });
prune(d, now);
d.tokens.push(hit);
write(env, d);
return secret;
}
function sessionValid(secret, { env = process.env, now = Date.now() } = {}) {
if (typeof secret !== 'string' || !secret) return false;
const h = hash(secret);
return read(env).sessions.some((s) => s && s.hash === h && Date.parse(s.expiresAt) > now);
}
function cookieValue(cookieHeader, name = COOKIE) {
for (const part of String(cookieHeader || '').split(';')) {
const i = part.indexOf('=');
if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
}
return '';
}
module.exports = { issueLaunchToken, redeemLaunchToken, sessionValid, cookieValue, storePath, COOKIE, TOKEN_TTL_MS, SESSION_TTL_MS };
return module.exports;
})();
const dashboardHtml = (() => {
const module = { exports: {} };
'use strict';
function renderOverridePage({ session }) {
const locked = !session;
return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>ThumbGate admin override</title>
<style>
:root{--bg:#0a0a0b;--bg-raised:#111113;--bg-card:#161618;--border:#222225;--text:#e8e8ec;--text-muted:#8b8b96;--cyan:#22d3ee;--cyan-dim:rgba(34,211,238,0.12);--green:#4ade80;--red:#f87171;--amber:#fbbf24;--font:-apple-system,BlinkMacSystemFont,'Segoe UI','Inter',Roboto,sans-serif;--mono:'SF Mono','Cascadia Code','JetBrains Mono','Fira Code',Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;font-family:var(--font);background:var(--bg);color:var(--text);line-height:1.6;-webkit-font-smoothing:antialiased}
.container{max-width:1060px;margin:0 auto;padding:0 24px}
nav{position:sticky;top:0;z-index:50;background:rgba(8,11,16,0.88);backdrop-filter:blur(16px);border-bottom:1px solid rgba(39,50,70,0.75);padding:8px 0}
nav .container{display:flex;justify-content:space-between;align-items:center;gap:12px}
.logo{font-weight:700;font-size:16px;letter-spacing:-0.02em;color:#f5f7fb;display:inline-flex;align-items:center;gap:10px;min-height:44px}
.mark{width:26px;height:26px;border-radius:8px;background:var(--cyan-dim);border:1px solid rgba(56,215,255,0.34);display:inline-flex;align-items:center;justify-content:center;color:var(--cyan);font-size:14px}
.navlink{color:var(--cyan);text-decoration:none;font-size:14px;font-weight:600;display:inline-block;padding:10px 14px}.navlink:hover{text-decoration:underline}
.tab{color:#f5f7fb;background:rgba(56,215,255,0.12);border:1px solid rgba(56,215,255,0.34);border-radius:999px;font-size:14px;font-weight:600;padding:6px 14px}
h1{font-size:26px;letter-spacing:-.02em;margin:32px 0 4px}
h2{font-size:12px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;margin:32px 0 12px}
.muted{color:var(--text-muted);font-size:13px}
.card{background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:16px 20px;margin:8px 0}
.row{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.hold{display:flex;align-items:center;justify-content:space-between;gap:16px;background:var(--bg-card);border:1px solid var(--border);border-left:3px solid var(--amber);border-radius:12px;padding:14px 20px;margin:8px 0}
code,.mono{font-family:var(--mono);font-size:12px}
.btn{background:var(--cyan);color:var(--bg);padding:8px 16px;border:none;border-radius:8px;font-weight:600;font-size:13px;cursor:pointer;white-space:nowrap}
.btn.ghost{background:transparent;color:var(--text);border:1px solid var(--border)}
.btn:hover:not(:disabled){opacity:.85}.btn:disabled{opacity:.35;cursor:not-allowed}
.btn.danger{background:transparent;color:var(--red);border:1px solid rgba(248,113,113,.4)}
.chip{display:inline-block;font-family:var(--mono);font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--border);color:var(--text-muted)}
.chip.hard{color:var(--red);border-color:rgba(248,113,113,.4);background:rgba(248,113,113,.08)}
.chip.ok{color:var(--green);border-color:rgba(74,222,128,.4)}
#confirmBox{position:sticky;top:61px;z-index:40;background:var(--bg-raised);border:1px solid rgba(34,211,238,.4);border-radius:12px;padding:14px 20px;margin:20px 0}
#confirmBox.armed{border-color:rgba(74,222,128,.6);background:#10190f}
.lrule{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:14px 0;border-bottom:1px solid var(--border)}.lrule:last-child{border-bottom:none}
.lrule-main{flex:1;min-width:240px}.lrule .cmd-full{margin:6px 0 0;max-height:96px}.lrule-actions{display:flex;gap:8px}
@media (max-width:640px){#confirmBox{position:static}}
.auth-input{background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:9px 14px;color:var(--text);font-family:var(--mono);font-size:13px;width:160px;letter-spacing:.08em}
.auth-input:focus{outline:none;border-color:var(--cyan)}
table{width:100%;border-collapse:collapse}
th{font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;text-align:left;padding:8px 12px;border-bottom:1px solid var(--border)}
td{padding:10px 12px;border-bottom:1px solid var(--border);vertical-align:top;font-size:13px}
tr:last-child td{border-bottom:none}
.cmd{font-family:var(--mono);font-size:12px;word-break:break-all;cursor:pointer;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.cmd.open{-webkit-line-clamp:unset;white-space:pre-wrap}
.cmd-full{font-family:var(--mono);font-size:12px;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin:8px 0 6px;white-space:pre-wrap;word-break:break-all;max-height:220px;overflow:auto;color:#f5f7fb}
.why{color:var(--text-muted);font-size:12px;margin-top:4px;line-height:1.45}
.pending-card{background:var(--bg-card);border:1px solid rgba(34,211,238,.35);border-left:3px solid var(--cyan);border-radius:12px;padding:14px 18px;margin:10px 0}
.pending-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px}
.toggle-link{background:none;border:none;color:var(--cyan);font-size:11px;padding:2px 0;cursor:pointer;font-family:var(--font)}
.toggle-link:hover{text-decoration:underline}
.overridable-row{background:rgba(34,211,238,.03)}
.hard-note{color:var(--text-muted);font-size:11px;margin-top:4px}
#result{min-height:22px;margin:8px 0;font-size:13px;color:var(--green)}
#result.err{color:var(--red)}
.tablewrap{overflow-x:auto;padding:4px 8px}
</style></head><body>
<nav><div class="container"><span class="logo"><span class="mark">&#10003;</span>ThumbGate</span><span><a class="navlink" id="dashLink" href="/dashboard">&larr; Dashboard</a><span class="tab">Admin override</span></span></div></nav>
<div class="container">
<h1>Admin override</h1>
<p class="muted">Only you, the person, can lift a gate here. An agent can open this page, but it cannot approve.</p>
${locked ? `<div class="card"><strong>This page is locked.</strong> <span class="muted">Open it from <code>thumbgate dashboard --open</code>, which hands a one-time link straight to your browser. If this tab was opened from an old link, run <code>thumbgate dashboard --open</code> again.</span></div>` : `
<div id="confirmBox"><div class="row"><div><strong>Approval unlock</strong><div class="muted">The buttons below stay off until you type APPROVE here. Nothing changes until you then click one.</div><div id="approvalSummary" class="muted" style="margin-top:4px;color:var(--text)">Loading pending items...</div></div>
<div><input id="confirm" class="auth-input" type="text" autocomplete="off" placeholder="Type here" aria-label="Type APPROVE to confirm"> <span id="armState" class="chip">locked</span></div></div></div>
<div id="result" role="status" aria-live="polite"></div>
<div id="pendingWrap" style="display:none"><h2>Waiting for your approval</h2><div id="pending"></div></div>
<h2>Current holds</h2><div id="holds">Loading...</div>
<h2>Recent blocks</h2><div id="blocks" class="card tablewrap">Loading...</div>
<h2>Rules that fired</h2><div id="rules" class="card">Loading...</div>
<h2>Learned rules</h2><div id="learned" class="card">Loading...</div>
<h2>Active allow-once grants and disabled rules</h2><div id="active" class="card">Loading...</div>
<script>
(function(){
var sp = new URLSearchParams(location.search);
var qp = new URLSearchParams();
if (sp.get('project')) qp.set('project', sp.get('project'));
if (sp.get('projectDir')) qp.set('projectDir', sp.get('projectDir'));
var q = qp.toString() ? '?' + qp.toString() : '';
document.getElementById('dashLink').href='/dashboard'+q;
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function btn(label, action, attrs, cls){return '<button class="btn '+(cls||'ghost')+'" data-action="'+action+'" '+attrs+(armed()?'':' disabled')+'>'+label+'</button>';}
function armed(){return document.getElementById('confirm').value.trim()==='APPROVE';}
function plainPattern(p){return String(p||'').replace(/\\\\([^A-Za-z0-9])/g,'$1');}
function ago(t){var s=Math.max(0,Math.round((Date.now()-new Date(t).getTime())/1000));return s<60?s+'s ago':s<3600?Math.round(s/60)+'m ago':s<86400?Math.round(s/3600)+'h ago':new Date(t).toLocaleDateString();}
var lastCounts={holds:0,overridable:0,hard:0};
function hardBlockHelp(gate){
var g=String(gate||'').toLowerCase();
if(/^tg-sec-mcp-mutating$/.test(g)) return 'Cannot lift globally here - approve the exact MCP call in your terminal with the printed thumbgate mcp-approve command.';
if(/self-protect|guard-tamper/.test(g)) return 'Cannot lift here — protects ThumbGate\u2019s own guard/config. Run it yourself in a terminal (type ! before it in Claude Code).';
if(/secret|exfil|canary/.test(g)) return 'Cannot lift here — secret/credential protection. Pass credentials via a vault wrapper or run in your own terminal.';
return 'Cannot lift here — catastrophic/irreversible hard block. Run it yourself in a terminal if intended.';
}
function renderSummary(){
var sumEl=document.getElementById('approvalSummary'); if(!sumEl) return;
var a=armed();
if(lastCounts.holds||lastCounts.overridable){
var parts=[];
if(lastCounts.holds) parts.push(lastCounts.holds+' hold'+(lastCounts.holds===1?'':'s'));
if(lastCounts.overridable) parts.push(lastCounts.overridable+' approvable block'+(lastCounts.overridable===1?'':'s'));
if(lastCounts.hard) parts.push(lastCounts.hard+' hard block'+(lastCounts.hard===1?'':'s')+' (terminal-only)');
sumEl.textContent=(a?'Unlocked. Click a button below (':'Ready to approve: ')+parts.join(' \u00b7 ')+(a?').':'.');
} else {
sumEl.textContent='No blocked commands are waiting for approval.'+(lastCounts.hard?' '+lastCounts.hard+' recent hard block'+(lastCounts.hard===1?'':'s')+': see each row below for what to do.':'');
}
}
function sync(){var a=armed();document.getElementById('confirmBox').className=a?'armed':'';var st=document.getElementById('armState');st.textContent=a?'unlocked':'locked';st.className='chip'+(a?' ok':'');document.querySelectorAll('button[data-action]').forEach(function(b){b.disabled=!a;});renderSummary();}
function load(){
fetch('/override/state'+q,{credentials:'same-origin'}).then(function(r){return r.json().then(function(b){return {ok:r.ok,b:b};});}).then(function(x){
if(!x.ok){document.getElementById('result').textContent=x.b.error||'Could not load.';return;}
var s=x.b;
var overridable=(s.recentBlocks||[]).filter(function(b){return b.overridable;});
var hardCount=(s.recentBlocks||[]).length-overridable.length;
var holdList=s.holdsOff?[]:(s.holds||[]);
lastCounts={holds:holdList.length,overridable:overridable.length,hard:hardCount};
renderSummary();
var pWrap=document.getElementById('pendingWrap');
var pEl=document.getElementById('pending');
if(holdList.length||overridable.length){
pWrap.style.display='';
var cards=[];
holdList.forEach(function(h){
cards.push('<div class="pending-card"><div class="row"><div><div class="pending-meta"><strong>Hold: '+esc(h.toolName||h.kind||'Action')+'</strong> <span class="chip">'+esc(h.kind||'hold')+'</span> <span class="muted">thumbs-down '+esc(ago(h.createdAt))+'</span></div>'
+(h.reason?'<div class="why"><strong>Why held:</strong> '+esc(h.reason)+'</div>':'')
+'</div>'+btn('Release hold','release-hold','data-id="'+esc(h.id)+'"','')+'</div></div>');
});
overridable.forEach(function(b){
var full=b.detail||b.shown||'';
cards.push('<div class="pending-card"><div class="row" style="align-items:flex-start"><div style="flex:1;min-width:260px"><div class="pending-meta"><span class="chip ok">approvable once</span> <code>'+esc(b.gate)+'</code> <span class="chip">'+esc(b.tool||'tool')+'</span> <span class="muted" title="'+esc(new Date(b.at).toLocaleString())+'">'+esc(ago(b.at))+'</span></div>'
+'<pre class="cmd-full">'+esc(full)+'</pre>'
+(b.reason?'<div class="why"><strong>Why blocked:</strong> '+esc(b.reason)+'</div>':'')
+'<div class="muted" style="font-size:12px;margin-top:4px">Clicking <strong>Allow once</strong> permits this exact '+esc(b.tool||'tool')+' call one time within 10 minutes.</div>'
+'</div>'+btn('Allow once (10 min)','allow-once','data-id="'+esc(b.id)+'"','')+'</div></div>');
});
pEl.innerHTML=cards.join('');
} else { pWrap.style.display='none'; pEl.innerHTML=''; }
document.getElementById('holds').innerHTML = s.holdsOff ? '<div class="card muted">Holds are off for this project.</div>' : (s.holds.length ?
s.holds.map(function(h){
return '<div class="hold"><div><strong>'+esc(h.toolName||h.kind||'Hold')+'</strong> <span class="chip">'+esc(h.kind||'hold')+'</span><div class="muted">'+(h.reason?esc(h.reason)+' &middot; ':'')+'thumbs-down '+esc(ago(h.createdAt))+'</div></div>'
+btn('Release','release-hold','data-id="'+esc(h.id)+'"')+'</div>';
}).join('')+(s.holds.length>1?'<div style="text-align:right;margin-top:8px">'+btn('Release all '+s.holds.length,'release-holds','')+'</div>':'')
: '<div class="card muted">No holds.</div>');
document.getElementById('blocks').innerHTML = s.recentBlocks.length ? '<table><thead><tr><th>Gate &amp; Tool</th><th>When</th><th>What was blocked &amp; why</th><th>Action</th></tr></thead><tbody>'+s.recentBlocks.map(function(b){
var full=b.detail||b.shown||'';
var truncated=full.length>(b.shown||'').length+2 || full.length>90;
return '<tr class="'+(b.overridable?'overridable-row':'')+'"><td><code>'+esc(b.gate)+'</code><div style="margin-top:4px"><span class="chip">'+esc(b.tool||'tool')+'</span></div></td><td class="muted" title="'+esc(new Date(b.at).toLocaleString())+'">'+esc(ago(b.at))+'</td>'
+'<td style="width:52%"><div class="cmd" data-short="'+esc(b.shown||full)+'" data-full="'+esc(full)+'" title="Click to toggle full command">'+esc(b.shown||full)+'</div>'
+(truncated?'<button type="button" class="toggle-link" data-toggle-cmd="1">Show full command</button>':'')
+(b.reason?'<div class="why"><strong>Why:</strong> '+esc(b.reason)+'</div>':'')
+'</td>'
+'<td>'+(b.overridable ? btn('Allow once (10 min)','allow-once','data-id="'+esc(b.id)+'"') : '<span class="chip hard">hard block</span><div class="hard-note">'+esc(hardBlockHelp(b.gate))+'</div>')+'</td></tr>';
}).join('')+'</tbody></table>' : '<div class="muted" style="padding:12px">No recent blocks recorded.</div>';
document.getElementById('rules').innerHTML = s.rules.length ? s.rules.map(function(g){
return '<div style="margin:6px 0"><code>'+esc(g.gate)+'</code> refused '+Number(g.blocked)+' call(s) '
+(g.disabled ? '<span class="muted">disabled until '+esc(new Date(g.disabledUntil).toLocaleString())+'</span> '+btn('Enable now','enable-rule','data-gate="'+esc(g.gate)+'"')
: g.hard ? '<span class="muted">hard block</span>' : btn('Disable for 1 hour','disable-rule','data-gate="'+esc(g.gate)+'"'))+'</div>';
}).join('') : 'No rules have refused calls yet.';
document.getElementById('learned').innerHTML = s.learned.length ? '<div class="muted">Learned from your thumbs-downs. You can undo Turn off.</div>'+s.learned.slice().sort(function(a,b){return (b.action==='block')-(a.action==='block');}).map(function(g){
var stops=g.action==='block';
return '<div class="lrule"><div class="lrule-main"><span class="chip '+(g.disabled?'':stops?'hard':'')+'">'+(g.disabled?'Off':stops?'Stops the agent':'Warns the agent')+'</span> <span class="muted">when it tries something like this:</span>'
+'<pre class="cmd-full" title="Rule ID: '+esc(g.id)+'">'+esc(plainPattern(g.pattern))+'</pre></div><div class="lrule-actions">'
+(g.disabled ? btn('Turn on','enable-learned','data-id="'+esc(g.id)+'"') : btn('Turn off','disable-learned','data-id="'+esc(g.id)+'"'))
+btn('Delete','remove-learned','data-id="'+esc(g.id)+'"','danger')+'</div></div>';
}).join('') : 'No learned rules in this project.';
var a=[];
s.allowOnce.forEach(function(g){a.push('<div>Allow once: <code>'+esc(g.gate||'')+'</code> ('+esc(g.tool||'tool')+') <code>'+esc(g.shown)+'</code> until '+esc(new Date(g.expiresAt).toLocaleString())+'</div>');});
document.getElementById('active').innerHTML = a.length ? a.join('') : '<span class="muted">None.</span>';
sync();
});
}
document.getElementById('confirm').addEventListener('input',sync);
function toggleCmd(td){
var el=td.querySelector('.cmd'); if(!el) return;
var open=el.classList.toggle('open');
el.textContent=open?(el.getAttribute('data-full')||el.textContent):(el.getAttribute('data-short')||el.textContent);
var btnEl=td.querySelector('[data-toggle-cmd]');
if(btnEl) btnEl.textContent=open?'Hide full command':'Show full command';
}
document.addEventListener('click',function(ev){
var t=ev.target.closest('[data-toggle-cmd], .cmd'); if(t){var td=t.closest('td'); if(td) toggleCmd(td); return;}
var b=ev.target.closest('button[data-action]'); if(!b) return;
var confirm=document.getElementById('confirm').value.trim();
var out=document.getElementById('result');
if(confirm!=='APPROVE'){out.textContent='Type APPROVE in the box first.';return;}
fetch('/override/action'+q,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},
body:JSON.stringify({action:b.dataset.action,id:b.dataset.id,gate:b.dataset.gate,confirm:confirm})})
.then(function(r){return r.json().then(function(j){out.className=r.ok?'':'err';out.textContent=j.message||j.error||(r.ok?'Done.':'Failed.');});})
.then(function(){document.getElementById('confirm').value='';load();});
});
load();
})();
</script>`}
</div></body></html>`;
}
module.exports = { renderOverridePage };
return module.exports;
})();
module.exports.dashboard = dashboardPage;
module.exports.session = dashboardSession;
module.exports.page = dashboardHtml;
