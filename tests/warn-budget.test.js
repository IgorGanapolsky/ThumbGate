'use strict';

// Bar 9 of the proof scorecard (Igor, 1 Dec 2026): under 10 low-value warnings per session.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wb = require('../scripts/warn-budget');

const warnOut = (...gates) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: gates.map((g) => `[GATE:${g}] WARNING: something (warn-by-default mode: logged, not blocked)`).concat(['Relevant lesson: keep this line']).join('\n') } });
const ctx = (out) => JSON.parse(out).hookSpecificOutput.additionalContext;

function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-warn-'));
  try { return fn({ HOME: home }); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test('a gate warns once per session; other context lines stay', () => withHome((env) => {
  const first = wb.applyWarnBudget(warnOut('branch-governance-required'), { sessionId: 's1', env });
  assert.equal(first.suppressed, 0);
  assert.equal(wb.countWarnLines(first.output), 1);
  const again = wb.applyWarnBudget(warnOut('branch-governance-required'), { sessionId: 's1', env });
  assert.equal(again.suppressed, 1);
  assert.equal(wb.countWarnLines(again.output), 0);
  assert.match(ctx(again.output), /Relevant lesson: keep this line/);
  assert.equal(wb.countWarnLines(wb.applyWarnBudget(warnOut('branch-governance-required'), { sessionId: 's2', env }).output), 1, 'a new session hears it again');
}));

test('after the cap the rest of the session is quiet, with one note when the cap is reached', () => withHome((env) => {
  let shown = 0;
  let note = false;
  for (let i = 0; i < 30; i += 1) {
    const r = wb.applyWarnBudget(warnOut(`gate-${i}`), { sessionId: 's', env });
    shown += wb.countWarnLines(r.output);
    if (/further warnings are logged, not shown/.test(r.output)) note = true;
  }
  assert.equal(shown, wb.MAX_PER_SESSION);
  assert.ok(shown < 10);
  assert.ok(note);
}));

test('a deny, a missing session id, or THUMBGATE_WARN_BUDGET=off pass through untouched', () => withHome((env) => {
  const deny = JSON.stringify({ decision: 'block', reason: 'x', hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', additionalContext: '[GATE:a] WARNING: x' } });
  for (let i = 0; i < 3; i += 1) assert.equal(wb.applyWarnBudget(deny, { sessionId: 's', env }).output, deny);
  const w = warnOut('g');
  assert.equal(wb.applyWarnBudget(w, { env }).output, w);
  wb.applyWarnBudget(w, { sessionId: 'z', env });
  assert.equal(wb.applyWarnBudget(w, { sessionId: 'z', env: { ...env, THUMBGATE_WARN_BUDGET: 'off' } }).output, w);
}));

test('the token-shunt style warning line is recognised too', () => {
  assert.equal(wb.warnGateOf('ThumbGate warning (token-shunt, not blocked): whole-file read'), 'token-shunt');
  assert.equal(wb.warnGateOf('ThumbGate hold: thumbs-down received'), null);
});
