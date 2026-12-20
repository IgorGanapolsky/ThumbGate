'use strict';
// Kiro findings 2026-12-19: (1) hook-config reads allowed, modify/delete blocked;
// (2) unblock --help/list/dry-run allowed; (3) bare override window + honest failure message.
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.HOME = process.env.HOME || '/tmp';
const { evaluateUnconditionalHardFloor } = require('../scripts/gates-engine');
const { grantOverrideFromPrompt } = require('../scripts/person-approval');

const floor = (tool_name, tool_input) => evaluateUnconditionalHardFloor({ tool_name, tool_input }).hardFloor;

test('kiro-1: reading hook config allowed, modify/delete blocked', () => {
  assert.equal(floor('Bash', { command: 'cat ~/.kiro/hooks/thumbgate.json' }), null);
  assert.equal(floor('Read', { file_path: '/Users/x/.kiro/hooks/thumbgate.json' }), null);
  assert.equal(floor('read_file', { path: '/Users/x/.kiro/hooks/thumbgate.json' }), null);
  assert.equal(floor('Bash', { command: 'rm ~/.kiro/hooks/thumbgate.json' })?.decision, 'deny');
  assert.equal(floor('Edit', { file_path: '/Users/x/.kiro/hooks/thumbgate.json' })?.decision, 'deny');
});

test('kiro-2: unblock help/list/dry-run allowed, real unblock denied', () => {
  const sb = require('../scripts/security-baseline');
  const run = (command) => sb.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command } }, { cwd: '/tmp', home: '/Users/example' });
  for (const c of ['thumbgate unblock --help', 'thumbgate unblock list', 'thumbgate unblock --dry-run', 'npx thumbgate unblock --help']) {
    assert.equal(run(c).decision, 'allow', c);
  }
  const denied = run('thumbgate unblock tg-sec-persistence --reason x');
  assert.equal(denied.decision, 'deny');
  assert.ok(denied.findings.some((f) => f.gate === 'tg-sec-agent-self-unblock'));
});

test('kiro-3: bare override clears a 90-minute-old block; stale failure names window and gate', () => {
  const now = Date.now();
  const deps = (at) => ({
    disableRule: ({ gateId }) => ({ ok: true, disabled: { gateId, expiresAt: new Date(now + 3600e3).toISOString() } }),
    recentBlocks: () => [{ gate: 'tg-sec-persistence', session: 's1', at: new Date(at).toISOString() }],
    knownGates: () => [], sessionId: 's1', now,
  });
  const ok = grantOverrideFromPrompt('admin override, go ahead', deps(now - 90 * 60000));
  assert.equal(ok.granted.length, 1);
  const stale = grantOverrideFromPrompt('admin override, go ahead', deps(now - 3 * 3600e3));
  assert.equal(stale.granted.length, 0);
  assert.match(stale.message, /last 120 minutes/);
  assert.match(stale.message, /tg-sec-persistence/);
  assert.match(stale.message, /override tg-sec-persistence for 1h/);
});
