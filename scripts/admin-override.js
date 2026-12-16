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
const HINT = 'If the person wants to override, run `thumbgate dashboard --open` and ask them to approve in the browser.';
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
// A rule the person wrote (scripts/user-rules.js) is turned off with `thumbgate rules disable` or the "Your rules" panel,
// never by allow-once or the generic disable: those act on the finished deny and would also allow a hard block behind it.
if (id.startsWith('user-')) return true;
try { if (require('./gates-engine').isNeverUnblockable(id)) return true; } catch { /* fall through to the name check */ }
try { if (isSelfProtectGate(id)) return true; } catch { /* name check below */ }
return /secret|exfil|canary|self-protect|self-unblock|guard-tamper/i.test(id);
}
const USER_RULE_HINT = 'This is your own rule. Turn it off with `thumbgate rules disable <id>` or on the dashboard page (`thumbgate dashboard --open`).';
function appendHint(parsed, gateId) {
const hint = String(gateId || '').startsWith('user-') ? USER_RULE_HINT : HINT;
const hso = parsed.hookSpecificOutput;
if (hso && typeof hso.permissionDecisionReason === 'string') {
if (!hso.permissionDecisionReason.includes(hint)) hso.permissionDecisionReason = hso.permissionDecisionReason.trimEnd() + '\n' + hint;
} else if (hso && hso.permissionDecision === 'deny') {
hso.permissionDecisionReason = hint;
}
if (typeof parsed.reason === 'string' && !parsed.reason.includes(hint)) {
parsed.reason = parsed.reason.trimEnd() + '\n' + hint;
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
function recordRecentBlock({ tool, command, gate, reason }, env) {
const file = files.recent(env);
const list = readJson(file, []);
const key = commandKey(tool, command);
const next = (Array.isArray(list) ? list : []).filter((b) => b && b.key !== key);
next.push({ id: key.slice(0, 12), key, tool, command: String(command).slice(0, 4000), shown: shownText(command), gate,
reason: String(reason || '').split('\n')[0].slice(0, 300), at: new Date().toISOString() });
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
function disableRule({ gateId, ttlMs = DISABLE_TTL_MS, now = Date.now(), env = process.env } = {}) {
const id = String(gateId || '').trim();
if (!id || id.includes('*')) return { ok: false, error: 'Name exactly one rule.' };
if (neverOverridable(id)) return { ok: false, refused: true, error: id + ' is a hard block and is never disabled. Change the command instead.' };
const ttl = Math.min(Math.max(Number(ttlMs) || DISABLE_TTL_MS, 60 * 1000), 24 * 3600 * 1000);
const data = activeDisabled(env, now);
data[id] = { gateId: id, disabledAt: new Date(now).toISOString(), expiresAt: new Date(now + ttl).toISOString(), by: 'person-browser' };
writeJson(files.disabled(env), data);
audit({ toolName: 'admin-override-dashboard', decision: 'override', gateId: id, source: 'person-browser', message: 'rule disabled until ' + data[id].expiresAt });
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
const tmp = file + '.' + process.pid + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
fs.renameSync(tmp, file);
audit({ toolName: 'admin-override-dashboard', decision: mode === 'enable' ? 'override-ended' : 'override', gateId: id, source: 'person-browser', message: 'learned rule ' + mode + ' by the person in the browser' });
return { ok: true };
}
function applyPersonOverrides(output, input = {}, env = process.env) {
try {
const parsed = parseOutput(output);
if (!isDeny(parsed)) return output;
const { tool, command } = callOf(input);
const reason = reasonOf(parsed);
const gate = gateOf(parsed, reason);
if (!neverOverridable(gate)) {
const once = consumeAllowOnce({ tool, command, env });
if (once) {
audit({ toolName: tool || 'tool', decision: 'allow', gateId: gate, source: 'person-browser', message: 'allow once (approved by the person in the override page) used for ' + gate });
return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', additionalContext: 'ThumbGate: the person allowed this exact call once in the override page (' + gate + ').' } });
}
if (isRuleDisabled(gate, env)) {
audit({ toolName: tool || 'tool', decision: 'warn', gateId: gate, source: 'person-browser', message: gate + ' is disabled by the person in the override page; not blocked' });
return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'ThumbGate warning: ' + gate + ' is disabled by the person in the override page for now; logged, not blocked.' } });
}
}
try { recordRecentBlock({ tool, command, gate, reason }, env); } catch { /* listing is best effort */ }
return JSON.stringify(appendHint(parsed, gate));
} catch {
return output; // never change a verdict because the override layer failed
}
}
module.exports = {
HINT, ALLOW_ONCE_TTL_MS, DISABLE_TTL_MS, CONFIRM_WORD,
applyPersonOverrides, grantAllowOnce, consumeAllowOnce, listAllowOnce, readRecentBlocks,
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
body{font:15px/1.45 system-ui,sans-serif;max-width:900px;margin:24px auto;padding:0 16px;color:#111;background:#fafafa}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:24px 0 8px}
.muted{color:#555}.card{background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;margin:8px 0}
code{background:#f0f0f0;padding:1px 4px;border-radius:4px;word-break:break-all}
button{padding:4px 10px;margin-left:6px;cursor:pointer}input[type=text]{padding:4px 6px}
#confirmBox{position:sticky;top:0;background:#fff8d6;border:1px solid #e0c860;border-radius:8px;padding:10px;margin:12px 0}
#result{min-height:20px;margin:8px 0}
</style></head><body>
<h1>ThumbGate admin override</h1>
<p class="muted">Only you, the person, can lift a gate here. An agent can open this page, but it cannot approve.</p>
${locked ? `<div class="card"><strong>This page is locked.</strong> Open it from <code>thumbgate dashboard --open</code>, which hands a one-time link straight to your browser. If this tab was opened from an old link, run <code>thumbgate dashboard --open</code> again.</div>` : `
<div id="confirmBox">To approve an action, type <strong>APPROVE</strong> here, then click the action:
<input id="confirm" type="text" autocomplete="off" placeholder="APPROVE" aria-label="Type APPROVE to confirm"></div>
<div id="result" role="status" aria-live="polite"></div>
<h2>Current holds</h2><div id="holds" class="card">Loading...</div>
<h2>Recent blocks</h2><div id="blocks" class="card">Loading...</div>
<h2>Rules that fired</h2><div id="rules" class="card">Loading...</div>
<h2>Learned rules</h2><div id="learned" class="card">Loading...</div>
<h2>Your rules</h2>
<p class="muted">Rules you write ahead of time apply to this project on the agent's next command. A warn rule adds a warning; a block rule refuses the call. Built-in hard blocks always win.</p>
<div id="mine" class="card">Loading...</div>
<div class="card" id="newRule"><strong id="nrTitle">Add a rule</strong><br>
<input id="nrName" type="text" size="18" placeholder="name (optional)" aria-label="Rule name">
<input id="nrPattern" type="text" size="36" placeholder="regex, e.g. terraform\\s+apply" aria-label="Pattern">
<select id="nrAction" aria-label="Action"><option value="warn">warn</option><option value="block">block</option></select>
<select id="nrTool" aria-label="Tool"><option>Bash</option><option>Write</option><option>Edit</option><option>MultiEdit</option><option>WebFetch</option></select><br>
<input id="nrMessage" type="text" size="64" placeholder="message the agent sees (optional)" aria-label="Message">
<button data-action="preview-custom" type="button">Preview on my history</button>
<button data-action="create-custom" id="nrSave" type="button">Add rule</button>
<button id="nrCancel" type="button" style="display:none">Cancel edit</button></div>
<h2>Active allow-once grants and disabled rules</h2><div id="active" class="card">Loading...</div>
<script>
(function(){
var project = new URLSearchParams(location.search).get('project') || '';
var q = project ? '?project=' + encodeURIComponent(project) : '';
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function btn(label, action, attrs){return '<button data-action="'+action+'" '+attrs+'>'+label+'</button>';}
function load(){
fetch('/override/state'+q,{credentials:'same-origin'}).then(function(r){return r.json().then(function(b){return {ok:r.ok,b:b};});}).then(function(x){
if(!x.ok){document.getElementById('result').textContent=x.b.error||'Could not load.';return;}
var s=x.b;
document.getElementById('holds').innerHTML = s.holdsOff ? 'Holds are off for this project.' : (s.holds.length ? s.holds.length+' thumbs-down hold(s) active. '+btn('Release holds','release-holds','') : 'No holds.');
document.getElementById('blocks').innerHTML = s.recentBlocks.length ? s.recentBlocks.map(function(b){
return '<div style="margin:6px 0"><code>'+esc(b.shown)+'</code><br><span class="muted">'+esc(b.gate)+' at '+esc(new Date(b.at).toLocaleString())+'</span> '
+(b.overridable ? btn('Allow once (10 min)','allow-once','data-id="'+esc(b.id)+'"') : '<span class="muted">hard block: change the command instead</span>')+'</div>';
}).join('') : 'No recent blocks recorded.';
document.getElementById('rules').innerHTML = s.rules.length ? s.rules.map(function(g){
return '<div style="margin:6px 0"><code>'+esc(g.gate)+'</code> refused '+Number(g.blocked)+' call(s) '
+(g.disabled ? '<span class="muted">disabled until '+esc(new Date(g.disabledUntil).toLocaleString())+'</span> '+btn('Enable now','enable-rule','data-gate="'+esc(g.gate)+'"')
: g.hard ? '<span class="muted">hard block</span>' : btn('Disable for 1 hour','disable-rule','data-gate="'+esc(g.gate)+'"'))+'</div>';
}).join('') : 'No rules have refused calls yet.';
document.getElementById('learned').innerHTML = s.learned.length ? s.learned.map(function(g){
return '<div style="margin:6px 0"><code>'+esc(g.id)+'</code> <span class="muted">'+esc(g.action)+' '+esc(g.pattern)+'</span> '
+(g.disabled ? btn('Enable','enable-learned','data-id="'+esc(g.id)+'"') : btn('Disable','disable-learned','data-id="'+esc(g.id)+'"'))
+btn('Remove','remove-learned','data-id="'+esc(g.id)+'"')+'</div>';
}).join('') : 'No learned rules in this project.';
var mineList = (s.custom && s.custom.rules) || [];
var mineHtml = s.custom && s.custom.error ? '<span class="muted">Could not read your rules: '+esc(s.custom.error)+'</span>' : '';
mineHtml += mineList.length ? mineList.map(function(g){
return '<div style="margin:6px 0"><code>'+esc(g.id)+'</code> <strong>'+esc(g.action)+'</strong> <code>'+esc(g.pattern)+'</code> <span class="muted">'+esc(g.toolNames.join(', '))+(g.disabled?' (off)':'')+'</span> '
+btn('Edit','edit-custom','data-id="'+esc(g.id)+'"')
+(g.disabled ? btn('Enable','enable-custom','data-id="'+esc(g.id)+'"') : btn('Disable','disable-custom','data-id="'+esc(g.id)+'"'))
+btn('Delete','delete-custom','data-id="'+esc(g.id)+'"')+'</div>';
}).join('') : (mineHtml ? '' : 'No rules of your own yet.');
if (s.custom && s.custom.ok === false && s.custom.reason) mineHtml += '<div class="muted" style="margin-top:6px">'+esc(s.custom.reason)+'</div>';
document.getElementById('mine').innerHTML = mineHtml;
window.__mine = mineList;
var a=[];
s.allowOnce.forEach(function(g){a.push('<div>Allow once: <code>'+esc(g.shown)+'</code> until '+esc(new Date(g.expiresAt).toLocaleString())+'</div>');});
document.getElementById('active').innerHTML = a.length ? a.join('') : 'None.';
});
}
var editing = '';
function setEditing(g){
editing = g ? g.id : '';
document.getElementById('nrName').value = g ? (g.name || '') : '';
document.getElementById('nrPattern').value = g ? g.pattern : '';
document.getElementById('nrAction').value = g ? g.action : 'warn';
document.getElementById('nrTool').value = g ? g.toolNames[0] : 'Bash';
document.getElementById('nrMessage').value = g ? (g.message || '') : '';
document.getElementById('nrTitle').textContent = g ? 'Edit ' + g.id : 'Add a rule';
document.getElementById('nrSave').textContent = g ? 'Save changes' : 'Add rule';
document.getElementById('nrSave').dataset.action = g ? 'update-custom' : 'create-custom';
document.getElementById('nrCancel').style.display = g ? '' : 'none';
}
document.getElementById('nrCancel').addEventListener('click',function(){setEditing(null);});
document.addEventListener('click',function(ev){
var b=ev.target.closest('button[data-action]'); if(!b) return;
var confirm=document.getElementById('confirm').value.trim();
var out=document.getElementById('result');
if(b.dataset.action==='edit-custom'){
var found=(window.__mine||[]).filter(function(g){return g.id===b.dataset.id;})[0];
if(found){setEditing(found);document.getElementById('nrPattern').focus();}
return;
}
if(confirm!=='APPROVE'){out.textContent='Type APPROVE in the box first.';return;}
var custom=/-custom$/.test(b.dataset.action);
var payload={action:b.dataset.action,id:b.dataset.id||editing,gate:b.dataset.gate,confirm:confirm};
if(custom){
payload.name=document.getElementById('nrName').value;
payload.pattern=document.getElementById('nrPattern').value;
payload.ruleAction=document.getElementById('nrAction').value;
payload.toolNames=[document.getElementById('nrTool').value];
payload.message=document.getElementById('nrMessage').value;
}
fetch('/override/action'+q,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},
body:JSON.stringify(payload)})
.then(function(r){return r.json().then(function(j){window.__lastOk=r.ok;out.textContent=j.message||j.error||(r.ok?'Done.':'Failed.');});})
.then(function(){document.getElementById('confirm').value='';if(window.__lastOk&&/^(create|update|delete)-custom$/.test(b.dataset.action)){setEditing(null);}load();});
});
load();
})();
</script>`}
</body></html>`;
}
module.exports = { renderOverridePage };
return module.exports;
})();
module.exports.dashboard = dashboardPage;
module.exports.session = dashboardSession;
module.exports.page = dashboardHtml;
