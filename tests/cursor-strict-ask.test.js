'use strict';

// #6343: strict mode escalates high-risk warnings, and the Cursor adapter keeps ask (and the security baseline)
// instead of dropping everything that is not a deny to a bare allow.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cursor-strict-'));
process.env.HOME = tmpHome;
process.env.THUMBGATE_NO_AUTO_UPDATE = '1';

const cursor = require('../scripts/cursor-shell-gate');
const core = require('../scripts/gate-check-core');

const warn = (note) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: note } });
const SENTINEL = '[GATE:workflow-sentinel] WARNING: Predicted workflow risk is elevated before execution. Why: destructive_delete, high_risk_action.';
const STRICT = { THUMBGATE_STRICT_ENFORCEMENT: '1' };

test('ask maps to Cursor ask with the reason, not to allow', () => {
  const out = cursor.preToolUseVerdictToCursor(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'Prints the GitHub token.' } }));
  assert.equal(out.permission, 'ask');
  assert.match(out.user_message, /GitHub token/);
  assert.match(out.agent_message, /GitHub token/);
});

test('a warning stays an allow but now carries the warning text', () => {
  const out = cursor.preToolUseVerdictToCursor(warn(SENTINEL), { env: {} });
  assert.equal(out.permission, 'allow');
  assert.match(out.agent_message, /destructive_delete/);
  assert.deepEqual(cursor.preToolUseVerdictToCursor('{}'), { permission: 'allow' });
});

test('strict mode: a high-risk warning asks; an ordinary note and default mode do not', () => {
  const asked = JSON.parse(core.strictWarningsAsk(warn(SENTINEL), STRICT));
  assert.equal(asked.hookSpecificOutput.permissionDecision, 'ask');
  assert.match(asked.hookSpecificOutput.permissionDecisionReason, /^Strict mode/);
  assert.equal(core.strictWarningsAsk(warn(SENTINEL), {}), warn(SENTINEL));
  assert.equal(core.strictWarningsAsk(warn('Lesson: run the tests first.'), STRICT), warn('Lesson: run the tests first.'));
  assert.equal(JSON.parse(core.strictWarningsAsk(warn(SENTINEL), { THUMBGATE_GOVERNANCE_MODE: 'live' })).hookSpecificOutput.permissionDecision, 'ask');
  const denied = JSON.stringify({ decision: 'block', hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', additionalContext: SENTINEL } });
  assert.equal(core.strictWarningsAsk(denied, STRICT), denied);
});

test('Cursor shell calls now go through the security baseline (gh auth token asks, strict denies on preToolUse)', async () => {
  const out = await cursor.runCursorShellGate(JSON.stringify({ command: 'gh auth token', cwd: tmpHome }), { env: process.env });
  assert.equal(out.permission, 'ask');
  assert.match(out.agent_message, /tg-sec-credential-read/);
  const saved = process.env.THUMBGATE_STRICT_ENFORCEMENT;
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  try {
    const strictOut = await cursor.runCursorShellGate(JSON.stringify({ command: 'gh auth token', cwd: tmpHome }), { env: process.env });
    assert.equal(strictOut.permission, 'deny');
  } finally {
    if (saved === undefined) delete process.env.THUMBGATE_STRICT_ENFORCEMENT; else process.env.THUMBGATE_STRICT_ENFORCEMENT = saved;
  }
  const plain = await cursor.runCursorShellGate(JSON.stringify({ command: 'npm test', cwd: tmpHome }), { env: process.env });
  assert.equal(plain.permission, 'allow');
});
