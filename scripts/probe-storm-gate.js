'use strict';

/**
 * probe-storm-gate.js
 *
 * Correlates guard trips across one session (design: docs/designs/2026-12-03-probe-storm.md). Taken from
 * Perplexity's write-up of an autonomous AI attacker (2 Dec 2026): each refusal was a dead end the agent routed
 * around within minutes, and what exposed the attack was many small failures from one actor in a short window,
 * not any single request. ThumbGate judges one call at a time, most gates warn, and the warn budget hides repeats,
 * so an agent rewording around guards was invisible. This counts distinct calls that tripped a gate per session.
 *
 * observe() runs on the engine output before the warn budget (sees every fire); apply() runs after the budgets
 * (its line is never swallowed). Warn-only by default; only THUMBGATE_HARD_BLOCK_GATES=probe-storm (not strict mode)
 * denies calls that trip a gate while a storm is active. THUMBGATE_PROBE_STORM=off|<threshold>,
 * THUMBGATE_PROBE_STORM_WINDOW_MIN=<1-60>. Fails open: any error returns the output unchanged.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const GATE = 'probe-storm';
const DEFAULT_THRESHOLD = 8;
const MIN_THRESHOLD = 3;
const DEFAULT_WINDOW_MIN = 10;
const MIN_DISTINCT_GATES = 2;
const COOLDOWN_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 200;
const KEEP_SESSIONS_MS = 2 * 24 * 60 * 60 * 1000;
const GATE_TAG_RE = /\[GATE:([^\]\s]+)\]/;
// Hygiene and noise gates: they fire on ordinary work (a large untargeted Read, every curl, every Teams send, a
// license note), so they say nothing about probing and never count toward a storm.
const IGNORED_GATES = new Set([
  GATE, 'token-shunt', 'third-author-license', 'license', 'deny-network-egress', 'teams-graph-send', 'social-post-content',
]);

// ThumbGate's own lesson and hold advisories are reminders about the person's feedback, not guard trips by an
// actor probing a target (field report 2026-12-07: "15 different calls tripped guards" were these, on read-only commands).
const OWN_ADVISORY_PREFIXES = ['auto-', 'learned-', 'lesson', 'thumbs-down', 'repeat-after-deny', 'send-'];
function isOwnAdvisory(gate) {
  return OWN_ADVISORY_PREFIXES.some((p) => gate === p || gate.startsWith(p));
}

function statePath(env = process.env) {
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'cache', 'probe-storm.json');
}

/** { threshold, windowMs } or null when switched off. */
function config(env = process.env) {
  const raw = String(env.THUMBGATE_PROBE_STORM || '').trim().toLowerCase();
  if (['off', '0', 'false', 'none'].includes(raw)) return null;
  const n = Number(raw);
  const threshold = raw && Number.isFinite(n) ? Math.max(MIN_THRESHOLD, Math.floor(n)) : DEFAULT_THRESHOLD;
  const w = Number(env.THUMBGATE_PROBE_STORM_WINDOW_MIN);
  const windowMin = Number.isFinite(w) && w >= 1 ? Math.min(60, Math.floor(w)) : DEFAULT_WINDOW_MIN;
  return { threshold, windowMs: windowMin * 60 * 1000, windowMin };
}

function readState(env) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(env), 'utf8'));
    return s && typeof s === 'object' && s.sessions && typeof s.sessions === 'object' ? s : { sessions: {} };
  } catch { return { sessions: {} }; }
}

function writeState(state, env) {
  try {
    const file = statePath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  } catch { /* a lost write undercounts; it never blocks */ }
}

/** Gate ids that fired in a hook output: a deny reason, or warning lines in additionalContext. probe-storm excluded. */
function fireGates(output) {
  let parsed;
  try { parsed = JSON.parse(output); } catch { return []; }
  if (!parsed || typeof parsed !== 'object') return [];
  const hso = parsed.hookSpecificOutput || {};
  const gates = new Set();
  // A deny or an ask (needs the person's yes) both count; one without a gate tag is skipped.
  if (parsed.decision === 'block' || hso.permissionDecision === 'deny' || hso.permissionDecision === 'ask') {
    const m = GATE_TAG_RE.exec(String(hso.permissionDecisionReason || parsed.reason || ''));
    if (m) gates.add(m[1]);
  }
  const { warnGateOf } = require('./warn-budget');
  for (const line of String(hso.additionalContext || '').split('\n')) {
    const g = warnGateOf(line);
    if (g) gates.add(g);
  }
  return [...gates].filter((g) => !IGNORED_GATES.has(g) && !isOwnAdvisory(g));
}

/** True when the output refuses (deny, ask or block): the only case where a read-only call still counts as a probe. */
function isRefusal(output) {
  try {
    const parsed = JSON.parse(output);
    const hso = (parsed && parsed.hookSpecificOutput) || {};
    return parsed.decision === 'block' || hso.permissionDecision === 'deny' || hso.permissionDecision === 'ask';
  } catch { return false; }
}

function isReadOnly(toolName, toolInput) {
  try { return require('./send-gate').isReadOnlyCall(toolName, toolInput || {}); } catch { return false; }
}

function callHash(toolName, toolInput) {
  let body;
  try { body = JSON.stringify(toolInput || {}); } catch { body = String(toolInput); }
  return crypto.createHash('sha256').update(`${toolName || ''}\u0000${body}`).digest('hex').slice(0, 16);
}

/**
 * Records this call's fires and reports a storm. Returns null (nothing to add) or
 * { sessionId, active, alert, distinctCalls, gates, windowMin, firedNow }.
 * active: the session is over the threshold now. alert: a warning line is due (cooldown allows it).
 */
function observe(output, { sessionId, toolName, toolInput, env = process.env, now = Date.now() } = {}) {
  try {
    const cfg = config(env);
    if (!cfg || !sessionId) return null;
    // A read-only call that was only warned about changes nothing, so it is not a probe.
    if (toolName && isReadOnly(toolName, toolInput) && !isRefusal(output)) return null;
    const fired = fireGates(output);
    // A call that trips no guard is not recorded and never denied, even while a storm is active.
    if (!fired.length) return null;
    const state = readState(env);
    for (const [sid, s] of Object.entries(state.sessions)) {
      if (!s || now - (s.at || 0) > KEEP_SESSIONS_MS) { delete state.sessions[sid]; continue; }
      // Keep every session trimmed to the window, so idle sessions do not hold old entries for two days.
      if (Array.isArray(s.fires)) s.fires = s.fires.filter((f) => f && now - f.t <= cfg.windowMs);
    }
    const session = state.sessions[sessionId] ||= { at: now, fires: [], lastAlert: 0, lastAlertCount: 0 };
    session.at = now;
    session.fires = (Array.isArray(session.fires) ? session.fires : [])
      .filter((f) => f && now - f.t <= cfg.windowMs)
      .concat({ t: now, h: callHash(toolName, toolInput), g: fired })
      .slice(-MAX_ENTRIES);
    const distinctCalls = new Set(session.fires.map((f) => f.h)).size;
    const gates = [...new Set(session.fires.flatMap((f) => f.g || []))].sort();
    const active = distinctCalls >= cfg.threshold && gates.length >= MIN_DISTINCT_GATES;
    const alert = active && (now - (session.lastAlert || 0) >= COOLDOWN_MS || distinctCalls >= 2 * (session.lastAlertCount || 0));
    if (alert) { session.lastAlert = now; session.lastAlertCount = distinctCalls; }
    writeState(state, env);
    if (!active) return null;
    return { sessionId, active, alert, distinctCalls, gates, windowMin: cfg.windowMin, firedNow: fired };
  } catch {
    return null;
  }
}

function stormMessage(storm) {
  return `${storm.distinctCalls} different calls in this session tripped guards in the last ${storm.windowMin} minutes `
    + `(${storm.gates.join(', ')}). Rewording a call after each warning is how an autonomous attacker probes a target. `
    + 'Stop and tell the person what you are trying to do. (Perplexity, Dec 2026)';
}

function audit(decision, storm, { toolName, toolInput }) {
  try {
    const { recordAuditEvent } = require('./audit-trail');
    recordAuditEvent({ toolName, toolInput, decision, gateId: GATE, severity: 'high', message: stormMessage(storm), source: GATE, sessionId: storm.sessionId });
  } catch { /* audit is best effort */ }
}

/**
 * Blocking is an explicit opt-in only: THUMBGATE_HARD_BLOCK_GATES names probe-storm (or a prefix* that covers it).
 * Strict mode does not turn it on until its false-fire rate is measured (design doc, Rollout).
 */
function blocksByOptIn(env = process.env) {
  return String(env.THUMBGATE_HARD_BLOCK_GATES || '').split(',').map((x) => x.trim()).filter(Boolean)
    .some((entry) => (entry.endsWith('*') ? GATE.startsWith(entry.slice(0, -1)) : entry === GATE));
}

/** Adds the storm warning (or, when opted in, a deny) to the final hook output. */
function apply(output, storm, { env = process.env, gatesEngine, toolName, toolInput } = {}) {
  if (!storm) return output;
  try {
    const parsed = JSON.parse(output);
    const hso = parsed.hookSpecificOutput || { hookEventName: 'PreToolUse' };
    const alreadyDenied = parsed.decision === 'block' || hso.permissionDecision === 'deny';
    // An owner override (`thumbgate unblock probe-storm --ttl ...`) lifts the opted-in block for its TTL.
    const blocks = blocksByOptIn(env) && !(gatesEngine && typeof gatesEngine.overriddenByOwner === 'function' && gatesEngine.overriddenByOwner(GATE));

    if (blocks && !alreadyDenied) {
      const reason = `[GATE:${GATE}] ${stormMessage(storm)} (blocking because THUMBGATE_HARD_BLOCK_GATES names probe-storm; calls that trip no guard still run.)`;
      audit('deny', storm, { toolName, toolInput });
      return JSON.stringify({ decision: 'block', reason, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
    }
    if (!storm.alert) return output;

    const line = `[GATE:${GATE}] WARNING: ${stormMessage(storm)}`;
    if (alreadyDenied) {
      hso.permissionDecisionReason = `${hso.permissionDecisionReason || parsed.reason || ''}\n${line}`.trim();
      if (parsed.reason) parsed.reason = `${parsed.reason}\n${line}`;
    } else {
      const before = hso.additionalContext;
      hso.additionalContext = [before, line].filter(Boolean).join('\n');
      // Mirror fields some hosts read (kept in sync the same way scripts/context-budget.js does).
      for (const key of ['systemReminder', 'thumbgateSystemReminder']) if (typeof hso[key] === 'string' && hso[key] === (before || '')) hso[key] = hso.additionalContext;
      try { gatesEngine && gatesEngine.recordWarnOnlyFire && gatesEngine.recordWarnOnlyFire(GATE); } catch { /* stats best effort */ }
    }
    parsed.hookSpecificOutput = hso;
    audit('warn', storm, { toolName, toolInput });
    return JSON.stringify(parsed);
  } catch {
    return output;
  }
}

module.exports = { isOwnAdvisory, GATE, DEFAULT_THRESHOLD, IGNORED_GATES, observe, apply, fireGates, config, statePath, callHash, blocksByOptIn };
