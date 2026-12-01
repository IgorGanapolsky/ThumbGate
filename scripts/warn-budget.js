'use strict';

// warn-budget — fewer than 10 warnings per session (Igor, 1 Dec 2026, bar 9 of the proof scorecard:
// "A warning nobody acts on is pure cost"). Since the 1 Dec cut most gates warn instead of block, and the
// same gate repeated its warning on every tool call. Now each gate warns once per session, and after
// MAX_PER_SESSION warnings the rest of the session is quiet. Blocks are never touched. The gate still
// counts every fire (gate-stats, audit trail), so its false-fire rate stays measurable.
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
  const kept = [];
  for (const line of lines) {
    const gate = warnGateOf(line);
    if (!gate) { kept.push(line); continue; }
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
  if (!suppressed && !noted) return { output, suppressed: 0 };
  hso.additionalContext = kept.filter((line) => line.trim()).join('\n');
  return { output: JSON.stringify(parsed), suppressed };
}

module.exports = { MAX_PER_SESSION, WARN_LINE, warnGateOf, countWarnLines, applyWarnBudget, statePath };
