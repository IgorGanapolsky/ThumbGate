'use strict';

// Field report, 9 Dec 2026, items 2 and 3: a refusal for a gate an agent can satisfy told the agent to ask the person,
// and satisfy_gate saved the proof under a different folder than the one the gate read, so the next send was refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Own home and feedback folder: other test files run in parallel and share the real ones.
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'satisfy-home-'));
Object.assign(process.env, {
  HOME: isolated,
  USERPROFILE: isolated,
  XDG_STATE_HOME: path.join(isolated, 'state'),
  THUMBGATE_FEEDBACK_DIR: isolated,
  THUMBGATE_NO_TELEMETRY: '1',
});
const engine = require('../scripts/gates-engine');
const holdRecord = require('../scripts/hold-record');

function refusal(gate) {
  const out = JSON.parse(engine.formatOutput({ decision: 'deny', gate, message: 'This posts a chat message as a person.' }));
  return out.hookSpecificOutput.permissionDecisionReason;
}

test('a gate with a satisfy path leads with it and never says to ask the person', () => {
  const text = refusal('outbound-message-as-user');
  assert.match(text, /Satisfy: save the proof to a file, run npx thumbgate satisfy --gate outbound_send_evidence --evidence/);
  assert.match(text, /resend within 5 minutes/);
  assert.doesNotMatch(text, /ask the person to run|ask them to run/i);
  assert.doesNotMatch(text.split('thumbgate.hold/1')[0], /An agent cannot approve it/);
});

test('the machine-readable hold says an agent can clear it, with the satisfy command', () => {
  const text = refusal('outbound-message-as-user');
  const hold = JSON.parse(text.slice(text.indexOf('thumbgate-hold: ') + 'thumbgate-hold: '.length));
  assert.equal(hold.agentCanClear, true);
  assert.match(hold.clearWith, /^npx thumbgate satisfy --gate outbound_send_evidence --evidence </);
  assert.doesNotMatch(hold.safeNextStep, /ask them to run/);
  assert.ok(holdRecord.holdFromDeny({ gate: 'x', message: 'm' }, 'Satisfy: run npx thumbgate satisfy --gate c --evidence <p>, then resend.').agentCanClear);
});

test('a gate with no agent path still says to ask the person', () => {
  assert.match(refusal('secret-exfiltration'), /ask the person to run it themselves/);
});

function withState(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satisfy-loc-'));
  const prev = engine.STATE_PATH;
  engine.STATE_PATH = path.join(dir, 'gate-state.json');
  try { return fn(dir); } finally { engine.STATE_PATH = prev; }
}

test('a refusal prints where it looked, and where a fresh satisfy was saved when that differs', () => {
  withState((dir) => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'satisfy-other-'));
    const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'satisfy-mine-'));
    engine.satisfyCondition('outbound_send_evidence', '', null, { cwd: other, source: 'mcp' });
    const where = engine.satisfyLocation('outbound_send_evidence', {}, { cwd: mine });
    assert.notEqual(where.projectKey, 'unassigned');
    assert.equal(where.stateFile, path.join(dir, 'gate-state.json'));
    assert.equal(where.elsewhere.length, 1);
    const steps = engine.buildReasoning({ id: 'g', unless: 'outbound_send_evidence' }, 'x', { cwd: mine }, {});
    const line = steps.find((s) => /Bypassable via satisfy_gate/.test(s));
    assert.match(line, /Looked in .*gate-state\.json for project/);
  });
});

test('no extra warning when the satisfy sits under the project the gate reads', () => {
  withState(() => {
    const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'satisfy-mine-'));
    engine.satisfyCondition('outbound_send_evidence', '', null, { cwd: mine, source: 'mcp' });
    const where = engine.satisfyLocation('outbound_send_evidence', {}, { cwd: mine });
    assert.deepEqual(where.elsewhere, []);
    assert.equal(engine.isConditionSatisfied('outbound_send_evidence', { cwd: mine }), true);
  });
});

test('the MCP satisfy_gate defaults to the session folder the hook reads, not the server folder', () => {
  const session = fs.mkdtempSync(path.join(os.tmpdir(), 'satisfy-session-'));
  const prev = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = session;
  try {
    assert.equal(require('../scripts/feedback-paths').sessionWorkingDir(), session);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_PROJECT_DIR; else process.env.CLAUDE_PROJECT_DIR = prev;
  }
});

test('a human-granted condition never gets the agent satisfy line', () => {
  for (const gate of ['gh-pr-create-restricted', 'gh-pr-merge-restricted', 'deny-network-egress']) {
    const cfg = engine.loadGatesConfig().gates.find((g) => g.id === gate);
    if (!cfg) continue;
    const text = refusal(gate);
    assert.doesNotMatch(text, /Satisfy: save the proof/, gate);
    const hold = JSON.parse(text.slice(text.indexOf('thumbgate-hold: ') + 16));
    assert.doesNotMatch(String(hold.clearWith || ''), /thumbgate satisfy/, gate);
  }
  assert.ok(engine.loadGatesConfig().gates.some((g) => g.unless === 'pr_merge_allowed' || g.unless === 'pr_create_allowed'));
});

test('the refusal looks where the hook evaluated: an options cwd wins over the server folder', () => {
  withState((server) => {
    // A real checkout's changed files can trigger task-scope-required before the PR gate.
    const original = process.cwd();
    const session = fs.mkdtempSync(path.join(server, 'satisfy-hookcwd-'));
    try {
      process.chdir(server);
      const result = engine.evaluateGates('Bash', { command: 'gh pr create --title a --body b' }, undefined, { cwd: session });
      assert.equal(result.gate, 'gh-pr-create-restricted');
      const line = result.reasoning.find((r) => /Bypassable via satisfy_gate/.test(r));
      assert.ok(line?.includes(`(${session})`), line || 'Expected a satisfy_gate location in the refusal');
    } finally {
      process.chdir(original);
      fs.rmSync(server, { recursive: true, force: true });
    }
  });
});
