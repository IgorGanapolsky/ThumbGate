'use strict';

/**
 * admin-override-dashboard.js: the person-only override page behind `thumbgate dashboard --open`.
 *
 * Igor, 15 Dec 2026: "If thumbgate is blocking something, a user can tell an agent 'remove the gate', and the agent
 * should run `thumbgate dashboard --open`." An agent may OPEN the page. Only the person may lift anything, so #6342
 * (human-only unblock) stays intact.
 *
 * How the person-only check works (scripts/override-session.js has the token details):
 *   1. `dashboard --open` makes a one-time token, stores only its SHA-256 hash, and hands the URL with the token
 *      straight to the browser launcher. The token is never printed to stdout or stderr, so the agent that ran the
 *      command does not get it from the command output.
 *   2. The browser trades the token (once, within 10 minutes) for an HttpOnly, SameSite=Strict session cookie.
 *   3. Every action needs that cookie, a same-origin loopback request, and the word APPROVE typed in the browser.
 *   4. The older dashboard Unblock panel's POST routes need the same session, so curl to /v1/unblock no longer works.
 *
 * Honest limit: this stops an agent that works through its command output and plain HTTP calls. An agent running as
 * the same OS user can still read the browser's cookie store or drive the browser; ThumbGate is not a sandbox
 * (docs/THREAT_MODEL.md). Every action is written to the audit log.
 */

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

// ---- hook output helpers ----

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
  try { if (require('./gates-engine').isNeverUnblockable(id)) return true; } catch { /* fall through to the name check */ }
  try { if (require('./admin-override').isSelfProtectGate(id)) return true; } catch { /* name check below */ }
  return /secret|exfil|canary|self-protect|self-unblock|guard-tamper/i.test(id);
}

function appendHint(parsed) {
  const hso = parsed.hookSpecificOutput;
  if (hso && typeof hso.permissionDecisionReason === 'string') {
    if (!hso.permissionDecisionReason.includes(HINT)) hso.permissionDecisionReason = hso.permissionDecisionReason.trimEnd() + '\n' + HINT;
  } else if (hso && hso.permissionDecision === 'deny') {
    hso.permissionDecisionReason = HINT;
  }
  if (typeof parsed.reason === 'string' && !parsed.reason.includes(HINT)) {
    parsed.reason = parsed.reason.trimEnd() + '\n' + HINT;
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

// ---- allow once ----

function readOnce(env) {
  const list = readJson(files.once(env), []);
  return Array.isArray(list) ? list : [];
}

/** Allow the exact call once, within ttlMs. Refused for gates that never unblock. */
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

/** Returns the grant and marks it used when an unexpired, unused allow-once matches this exact call. */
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

// ---- disabled rules ----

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

// ---- learned rules ----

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

// ---- the hook side ----

/**
 * Runs on every gate-check verdict. A deny becomes an allow only when the person granted allow-once for this exact
 * call, or disabled the rule that fired. Otherwise a deny gets the override hint, and the call is listed for the page.
 */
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
    return JSON.stringify(appendHint(parsed));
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
