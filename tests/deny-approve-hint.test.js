'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { formatOutput } = require('../scripts/gates-engine');

function reason(gate) {
  const out = JSON.parse(formatOutput({ decision: 'deny', gate, message: 'Known bad.' }));
  return out.hookSpecificOutput.permissionDecisionReason;
}

test('a refusal names the rule and the approve command', () => {
  const r = reason('protected-branch-push');
  assert.match(r, /^\[GATE:protected-branch-push\] Known bad\./);
  assert.match(r, /npx thumbgate unblock protected-branch-push --reason/);
});

test('a never-unblockable gate says there is no override', () => {
  const r = reason('secret-exfiltration');
  assert.match(r, /No override for secret-exfiltration/);
  assert.doesNotMatch(r, /thumbgate unblock/);
});

test('the hint follows the CLI refusal policy for secret-named gates', () => {
  assert.match(reason('secret-egress'), /No override for secret-egress/);
});
