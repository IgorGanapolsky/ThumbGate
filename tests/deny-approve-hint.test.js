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

test('non-git hard blocks ask for the exact command and why instead of branch and SHA', () => {
  for (const gate of ['rm-rf-home-or-root', 'db-drop-database-or-schema', 'secret-exfiltration']) {
    const r = reason(gate);
    assert.match(r, /give them the exact command and why/, gate);
    assert.doesNotMatch(r, /the branch, the expected remote SHA/, gate);
  }
});

test('git and force-push hard blocks still ask for the branch, the expected remote SHA and why', () => {
  for (const gate of ['force-push', 'git-reset-hard', 'shared-tree-force-default-branch']) {
    const r = reason(gate);
    assert.match(r, /give them the branch, the expected remote SHA and why/, gate);
    assert.doesNotMatch(r, /give them the exact command and why/, gate);
  }
});
