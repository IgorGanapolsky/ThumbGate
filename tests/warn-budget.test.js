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


test('a learned thumbs-down rule (auto-...) warns on EVERY repeat in a session, outside the cap', () => withHome((env) => {
  const learned = 'auto-migrate-env-prod-force-abc123';
  const first = wb.applyWarnBudget(warnOut(learned), { sessionId: 'L', env });
  assert.equal(wb.countWarnLines(first.output), 1);
  assert.doesNotMatch(ctx(first.output), /repeat/);
  const second = wb.applyWarnBudget(warnOut(learned), { sessionId: 'L', env });
  assert.equal(second.suppressed, 0);
  assert.equal(wb.countWarnLines(second.output), 1);
  assert.match(ctx(second.output), /repeat 1 of this learned mistake in this session/);
  // Filling the cap with shipped gates does not silence the learned rule.
  for (let i = 0; i < 30; i += 1) wb.applyWarnBudget(warnOut(`gate-${i}`), { sessionId: 'L', env });
  const later = wb.applyWarnBudget(warnOut(learned, 'gate-99'), { sessionId: 'L', env });
  assert.equal(wb.countWarnLines(later.output), 1, 'learned warning still shown; the shipped one past the cap is not');
  assert.match(ctx(later.output), new RegExp(`GATE:${learned}`));
}));

test('learned warnings do not use up the cap that shipped gates share', () => withHome((env) => {
  for (let i = 0; i < 20; i += 1) wb.applyWarnBudget(warnOut('auto-x'), { sessionId: 'C', env });
  let shown = 0;
  for (let i = 0; i < 30; i += 1) shown += wb.countWarnLines(wb.applyWarnBudget(warnOut(`gate-${i}`), { sessionId: 'C', env }).output);
  assert.equal(shown, wb.MAX_PER_SESSION);
}));

test('THUMBGATE_LEARNED_WARN_REPEAT=once restores once per session for learned rules', () => withHome((env) => {
  const e = { ...env, THUMBGATE_LEARNED_WARN_REPEAT: 'once' };
  assert.equal(wb.countWarnLines(wb.applyWarnBudget(warnOut('auto-y'), { sessionId: 'O', env: e }).output), 1);
  assert.equal(wb.countWarnLines(wb.applyWarnBudget(warnOut('auto-y'), { sessionId: 'O', env: e }).output), 0);
  assert.equal(wb.isLearnedGate('auto-y'), true);
  assert.equal(wb.isLearnedGate('branch-governance-required'), false);
}));

test('a team rule (team-tr_<16 hex>) warns on every repeat in a session, while custom team-* gates stay capped', () => withHome((env) => {
  const team = 'team-tr_859be42bc2eeac16';
  assert.equal(wb.isLearnedGate(team), true);
  assert.equal(wb.isLearnedGate('team-deploy-policy'), false);
  assert.equal(wb.countWarnLines(wb.applyWarnBudget(warnOut(team), { sessionId: 'T', env }).output), 1);
  const second = wb.applyWarnBudget(warnOut(team), { sessionId: 'T', env });
  assert.equal(wb.countWarnLines(second.output), 1, 'the repeat is shown, not silently dropped');
  assert.match(ctx(second.output), /repeat 1 of this learned mistake/);
  assert.equal(wb.countWarnLines(wb.applyWarnBudget(warnOut('team-deploy-policy'), { sessionId: 'C', env }).output), 1);
  assert.equal(wb.countWarnLines(wb.applyWarnBudget(warnOut('team-deploy-policy'), { sessionId: 'C', env }).output), 0, 'custom owner gate keeps session cap');
}));
