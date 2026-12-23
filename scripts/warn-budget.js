'use strict';

// warn-budget — fewer than 10 warnings per session (Igor, 1 Dec 2026, bar 9 of the proof scorecard:
// "A warning nobody acts on is pure cost"). Since the 1 Dec cut most gates warn instead of block, and the
// same gate repeated its warning on every tool call. Now each gate warns once per session, and after
// MAX_PER_SESSION warnings the rest of the session is quiet. Blocks are never touched. The gate still
// counts every fire (gate-stats, audit trail), so its false-fire rate stays measurable.
//
// Learned rules are the exception (12 Dec 2026 audit): a warning from a rule the person taught with a thumbs-down
// (gate id auto-...) is the repeat mistake ThumbGate exists to catch, so it shows on EVERY repeat in the session and never
// counts toward or is hidden by the cap. Before, the agent's second attempt at the same mistake in one session got an
// empty hook answer. THUMBGATE_LEARNED_WARN_REPEAT=once restores the old once-per-session behaviour for learned rules.
//
// THUMBGATE_WARN_BUDGET=off shows every warning; a number sets the per-session cap.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_PER_SESSION = 8;
const KEEP_SESSIONS_MS = 2 * 24 * 60 * 60 * 1000;
// "[GATE:<id>] WARNING: ..." from gates-engine, "ThumbGate warning (<id>, not blocked): ..." from gate-check-core.
const WARN_LINE = /^\s*(?:\[GATE:([^\]\s]+)\][^\n]*\b(?:WARNING|warn(?:ing|-only|-by-default))\b|ThumbGate warning \(([^,)\s]+))/i;

function statePath(env = process.env) {
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'cache', 'warn-budget.json');
}

function readState(env) {
  try { return JSON.parse(fs.readFileSync(statePath(env), 'utf8')); } catch { return { sessions: {} }; }
}

function writeState(state, env) {
  try {
    const file = statePath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  } catch { /* a lost write shows one extra warning, never hides a block */ }
}

function budget(env) {
  const raw = String(env.THUMBGATE_WARN_BUDGET || '').trim().toLowerCase();
  if (['off', '0', 'false', 'none'].includes(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : MAX_PER_SESSION;
}

// A rule a person taught (auto-promoted gate from a thumbs-down, or a rule shared through ThumbGate Team), not a shipped check.
// A team rule has the id team-<id>; without it a teammate's second attempt at the same command got an empty hook answer.
function isLearnedGate(gate) {
  return /^(?:auto|team)-/.test(String(gate || ''));
}

function learnedRepeatsShown(env) {
  return String(env.THUMBGATE_LEARNED_WARN_REPEAT || '').trim().toLowerCase() !== 'once';
}

function warnGateOf(line) {
  const m = WARN_LINE.exec(line);
  return m ? (m[1] || m[2]) : null;
}

/** Number of warning lines in a hook output (what the agent sees). */
function countWarnLines(output) {
  try {
    const parsed = JSON.parse(output);
    const ctx = String((parsed.hookSpecificOutput || {}).additionalContext || '');
    return ctx.split('\n').filter((line) => warnGateOf(line)).length;
  } catch { return 0; }
}

/**
 * Drop repeat warnings from a gate-check output. Returns the output to print and what was dropped.
 * A deny, an output without a session id, or THUMBGATE_WARN_BUDGET=off passes through unchanged.
 */
function applyWarnBudget(output, { sessionId, env = process.env, now = Date.now() } = {}) {
  const cap = budget(env);
  if (!cap || !sessionId) return { output, suppressed: 0 };
  let parsed;
  try { parsed = JSON.parse(output); } catch { return { output, suppressed: 0 }; }
  const hso = parsed.hookSpecificOutput;
  if (!hso || parsed.decision === 'block' || hso.permissionDecision === 'deny') return { output, suppressed: 0 };
  const lines = String(hso.additionalContext || '').split('\n');
  if (!lines.some((line) => warnGateOf(line))) return { output, suppressed: 0 };

  const state = readState(env);
  state.sessions ||= {};
  for (const [sid, s] of Object.entries(state.sessions)) if (!s || now - (s.at || 0) > KEEP_SESSIONS_MS) delete state.sessions[sid];
  const session = state.sessions[sessionId] ||= { at: now, shown: 0, gates: {}, suppressed: 0 };
  session.at = now;

  let suppressed = 0;
  let noted = false;
  let annotated = false;
  const kept = [];
  const learnedAlways = learnedRepeatsShown(env);
  for (const line of lines) {
    const gate = warnGateOf(line);
    if (!gate) { kept.push(line); continue; }
    if (learnedAlways && isLearnedGate(gate)) {
      session.learned ||= {};
      session.learned[gate] = (session.learned[gate] || 0) + 1;
      const n = session.learned[gate];
      if (n > 1) annotated = true;
      kept.push(n > 1 ? `${line} (repeat ${n - 1} of this learned mistake in this session)` : line);
      continue;
    }
    if (session.gates[gate] || session.shown >= cap) {
      session.gates[gate] = (session.gates[gate] || 0) + 1;
      suppressed += 1;
      continue;
    }
    session.gates[gate] = 1;
    session.shown += 1;
    if (session.shown === cap) noted = true;
    kept.push(session.shown === cap ? `${line}\n(ThumbGate: that is ${cap} warnings this session; further warnings are logged, not shown. Blocks still apply.)` : line);
  }
  session.suppressed += suppressed;
  writeState(state, env);
  if (!suppressed && !noted && !annotated) return { output, suppressed: 0 };
  hso.additionalContext = kept.filter((line) => line.trim()).join('\n');
  return { output: JSON.stringify(parsed), suppressed };
}

module.exports = { MAX_PER_SESSION, WARN_LINE, warnGateOf, isLearnedGate, countWarnLines, applyWarnBudget, statePath };
