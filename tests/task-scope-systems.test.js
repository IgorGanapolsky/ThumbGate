'use strict';
process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';

// A task scope can name the MCP servers an agent may reach. Anything else is denied.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gatesEngine = require('../scripts/gates-engine.js');
const { setTaskScope, evaluateTaskScopeSystemGate, loadGovernanceState } = gatesEngine;

const ORIGINAL = {
  GOVERNANCE_STATE_PATH: gatesEngine.GOVERNANCE_STATE_PATH,
  STATE_PATH: gatesEngine.STATE_PATH,
  CONSTRAINTS_PATH: gatesEngine.CONSTRAINTS_PATH,
  STATS_PATH: gatesEngine.STATS_PATH,
};
const ORIGINAL_FEEDBACK_DIR = process.env.THUMBGATE_FEEDBACK_DIR;
let sandbox;

test.beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-systems-'));
  gatesEngine.GOVERNANCE_STATE_PATH = path.join(sandbox, 'governance-state.json');
  gatesEngine.STATE_PATH = path.join(sandbox, 'gate-state.json');
  gatesEngine.CONSTRAINTS_PATH = path.join(sandbox, 'session-constraints.json');
  gatesEngine.STATS_PATH = path.join(sandbox, 'gate-stats.json');
  process.env.THUMBGATE_FEEDBACK_DIR = path.join(sandbox, 'feedback');
  delete process.env.THUMBGATE_SESSION_AGENT;
  delete process.env.THUMBGATE_SESSION_ID;
  delete process.env.CLAUDE_SESSION_ID;
});
test.afterEach(() => {
  Object.assign(gatesEngine, ORIGINAL);
  if (ORIGINAL_FEEDBACK_DIR === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
  else process.env.THUMBGATE_FEEDBACK_DIR = ORIGINAL_FEEDBACK_DIR;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test('no allowedSystems means no system limit (historical behaviour)', () => {
  setTaskScope({ allowedPaths: ['src/**'] });
  assert.strictEqual(evaluateTaskScopeSystemGate('mcp__Slack__slack_send_message', loadGovernanceState()), null);
});

test('a listed system is reachable, an unlisted one is denied', () => {
  const scope = setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack', 'mcp__Gmail__x', ' slack '] });
  assert.deepStrictEqual(scope.allowedSystems, ['slack', 'gmail']);
  const state = loadGovernanceState();
  assert.strictEqual(evaluateTaskScopeSystemGate('mcp__Slack__slack_send_message', state), null);
  const denied = evaluateTaskScopeSystemGate('mcp__Stripe__send_money', state);
  assert.strictEqual(denied.decision, 'deny');
  assert.strictEqual(denied.gate, 'task-scope-system-not-allowed');
});

test('built-in tools and ThumbGate\'s own server are never blocked by the system limit', () => {
  setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack'] });
  const state = loadGovernanceState();
  for (const name of ['Bash', 'Edit', 'mcp__ThumbGate__set_task_scope', 'mcp__thumbgate__gate_check', 'mcp__remote-devices__thumbgate__set_task_scope', 'mcp__plugin_thumbgate_thumbgate__get_scope_state']) {
    assert.strictEqual(evaluateTaskScopeSystemGate(name, state), null, name);
  }
});

test('clearing the scope lifts the system limit', () => {
  setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack'] });
  setTaskScope({ clear: true });
  assert.strictEqual(evaluateTaskScopeSystemGate('mcp__Stripe__send_money', loadGovernanceState()), null);
});

test('an expired lease still limits systems: expiry never lifts a boundary', () => {
  setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack'], ttlMs: 60000 });
  const state = loadGovernanceState();
  state.taskScope.expiresAt = Date.now() - 1000;
  assert.strictEqual(evaluateTaskScopeSystemGate('mcp__Stripe__send_money', state).decision, 'deny');
});

test('re-declaring a scope without allowedSystems keeps the limit; an empty list removes it', () => {
  setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack'] });
  const kept = setTaskScope({ allowedPaths: ['lib/**'] });
  assert.deepStrictEqual(kept.allowedSystems, ['slack']);
  assert.strictEqual(evaluateTaskScopeSystemGate('mcp__Stripe__send_money', loadGovernanceState()).decision, 'deny');
  const removed = setTaskScope({ allowedPaths: ['lib/**'], allowedSystems: [] });
  assert.deepStrictEqual(removed.allowedSystems, []);
  assert.strictEqual(evaluateTaskScopeSystemGate('mcp__Stripe__send_money', loadGovernanceState()), null);
});

test('malformed allowedSystems is an error, never a silent "no limit"', () => {
  for (const bad of ['Slack', null, [' '], ['Slack', ''], {}]) {
    assert.throws(() => setTaskScope({ allowedPaths: ['src/**'], allowedSystems: bad }), /allowedSystems/);
  }
});

test('a lookalike server name is not the ThumbGate exemption', () => {
  setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack'] });
  const state = loadGovernanceState();
  assert.strictEqual(evaluateTaskScopeSystemGate('mcp__thumbgate-evil__x', state).decision, 'deny');
  // a connector whose name normalises to "thumbgate__x" must not ride the ThumbGate exemption
  assert.strictEqual(evaluateTaskScopeSystemGate('mcp__thumbgate__x__tool', state).decision, 'deny');
});

test('the denial survives the default (warn-by-default) enforcement posture', () => {
  setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack'] });
  const denied = evaluateTaskScopeSystemGate('mcp__Stripe__send_money', loadGovernanceState());
  const saved = process.env.THUMBGATE_STRICT_ENFORCEMENT;
  delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
  try {
    assert.strictEqual(gatesEngine.applyEnforcementPosture(denied).decision, 'deny');
  } finally {
    if (saved !== undefined) process.env.THUMBGATE_STRICT_ENFORCEMENT = saved;
  }
});

test('the public evaluators apply the limit to a real tool call', async () => {
  setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack'] });
  const sync = gatesEngine.evaluateGates('mcp__Stripe__send_money', {});
  assert.strictEqual(sync.decision, 'deny');
  assert.strictEqual(sync.gate, 'task-scope-system-not-allowed');
  const asyncResult = await gatesEngine.evaluateGatesAsync('mcp__Stripe__send_money', {});
  assert.strictEqual(asyncResult.decision, 'deny');
  assert.strictEqual(asyncResult.gate, 'task-scope-system-not-allowed');
  assert.strictEqual(evaluateTaskScopeSystemGate('mcp__Slack__post_message', loadGovernanceState()), null);
});

test('the timeout fallback (blocking floor) keeps the system limit', () => {
  setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack'] });
  const floor = gatesEngine.evaluateBlockingFloor({ tool_name: 'mcp__Linear__ListIssues', tool_input: {} });
  assert.ok(floor && floor.decision === 'deny' && floor.gate === 'task-scope-system-not-allowed', JSON.stringify(floor));
  const ok = gatesEngine.evaluateBlockingFloor({ tool_name: 'mcp__Slack__slack_read_channel', tool_input: {} });
  assert.ok(!ok || ok.gate !== 'task-scope-system-not-allowed');
});

test('non-string allowedSystems entries are a 400-class error', () => {
  assert.throws(() => setTaskScope({ allowedPaths: ['src/**'], allowedSystems: [{}] }), (e) => e.statusCode === 400);
  assert.throws(() => setTaskScope({ allowedPaths: ['src/**'], allowedSystems: 'Slack' }), (e) => e.statusCode === 400);
});

test('the operator bypass keeps the system limit', async () => {
  setTaskScope({ allowedPaths: ['src/**'], allowedSystems: ['Slack'] });
  const { evaluateGateCheck } = require('../scripts/gate-check-core.js');
  const env = { ...process.env, THUMBGATE_HOTFIX_BYPASS: '1' };
  const denied = JSON.parse(await evaluateGateCheck({ tool_name: 'mcp__Linear__ListIssues', tool_input: {} }, { env, skipBaselineUpsell: true }));
  assert.ok(/task-scope-system-not-allowed/.test(JSON.stringify(denied)), JSON.stringify(denied));
  const ok = JSON.parse(await evaluateGateCheck({ tool_name: 'mcp__Slack__slack_read_channel', tool_input: {} }, { env, skipBaselineUpsell: true }));
  assert.ok(!/task-scope-system-not-allowed/.test(JSON.stringify(ok)), JSON.stringify(ok));
});

test('an explicit session id that starts with "project-" does not inherit the legacy scope', () => {
  fs.writeFileSync(gatesEngine.GOVERNANCE_STATE_PATH, JSON.stringify({ taskScope: { allowedPaths: ['x/**'], allowedSystems: ['slack'] } }));
  process.env.THUMBGATE_SESSION_ID = 'project-my-own-session';
  assert.strictEqual(loadGovernanceState().taskScope, null);
  delete process.env.THUMBGATE_SESSION_ID;
  assert.ok(loadGovernanceState().taskScope, 'a session with no id still reads the legacy file once');
});
