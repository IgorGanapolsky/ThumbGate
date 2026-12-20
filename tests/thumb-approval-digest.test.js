'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const d = require('../scripts/thumb-approval-digest');

test('low-risk read/test auto-passes, destructive holds', () => {
  assert.equal(d.classifyAction({ command: 'git status' }), 'auto-pass');
  assert.equal(d.classifyAction({ command: 'npm test' }), 'auto-pass');
  assert.equal(d.classifyAction({ command: 'terraform destroy -auto-approve' }), 'hold');
  assert.equal(d.classifyAction({ command: 'git push --force origin main' }), 'hold');
  assert.equal(d.classifyAction({ command: 'some-unknown-tool --do-thing' }), 'hold');
});

test('digest caps at 5, counts overflow and auto-pass', () => {
  const actions = [
    ...Array.from({ length: 7 }, (_, i) => ({ id: i, command: 'rm -rf /tmp/x' + i, summary: 's', repo: 'r', diff: 'd', reason: 'why', rollback: 'git checkout' })),
    { command: 'ls -la' },
  ];
  const digest = d.buildDigest(actions);
  assert.equal(digest.items.length, 5);
  assert.equal(digest.overflow, 2);
  assert.equal(digest.autoPassed, 1);
  assert.equal(digest.ready, true);
});

test('thumbs-down proposes inert rule; confirmation activates', () => {
  const rule = d.proposeRuleFromThumb(
    { id: 'a1', command: 'aws ec2 terminate-instances --ids i-1' },
    { verdict: 'down', reason: 'prod instance' },
  );
  assert.equal(rule.status, 'proposed');
  assert.equal(rule.decision, 'require-approval');
  assert.match(rule.constraintLine, /without explicit human approval/);
  assert.equal(d.confirmRule(rule, 'igor').status, 'active');
  assert.throws(() => d.confirmRule(rule, ''));
  assert.equal(d.proposeRuleFromThumb({ command: 'ls' }, { verdict: 'up' }), null);
});
