'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fixtureDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-satisfy-evidence-')));
const callerDir = path.join(fixtureDir, 'caller');
const gatesConfigPath = path.join(fixtureDir, 'gates.json');
const extraGatesPath = path.join(fixtureDir, 'extra-gates.json');
const envNames = ['HOME', 'USERPROFILE', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_STATE_DIR', 'THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_GATES_CONFIG', 'THUMBGATE_EXTRA_GATES', 'XDG_STATE_HOME'];
const originalEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));

fs.mkdirSync(callerDir, { recursive: true });
fs.writeFileSync(gatesConfigPath, JSON.stringify({
  version: 1,
  gates: [{ id: 'fixture-send-gate', unless: 'fixture_file_proof', unlessEvidenceFile: true }],
}));
process.env.HOME = fixtureDir;
process.env.USERPROFILE = fixtureDir;
process.env.CLAUDE_PROJECT_DIR = callerDir;
process.env.THUMBGATE_STATE_DIR = path.join(fixtureDir, 'state');
process.env.THUMBGATE_FEEDBACK_DIR = path.join(fixtureDir, 'feedback');
process.env.THUMBGATE_GATES_CONFIG = gatesConfigPath;
process.env.THUMBGATE_EXTRA_GATES = extraGatesPath;
process.env.XDG_STATE_HOME = path.join(fixtureDir, 'xdg-state');

const gatesEngine = require('../scripts/gates-engine');
const { runCli, satisfyGate } = require('../scripts/gate-satisfy');
const { handleRequest } = require('../adapters/mcp/server-stdio');

function resetState() {
  fs.rmSync(gatesEngine.STATE_PATH, { force: true });
}

function captureStdout(fn) {
  const chunks = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    return { result: fn(), stdout: chunks.join('') };
  } finally {
    process.stdout.write = originalWrite;
  }
}

async function callMcpSatisfy(gate, evidence) {
  const response = await handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'satisfy_gate', arguments: { gate, evidence } },
  });
  return JSON.parse(response.content[0].text);
}

test.after(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(fixtureDir, { recursive: true, force: true });
});

test('CLI and MCP reject missing required evidence without recording satisfaction', async () => {
  const cli = captureStdout(() => runCli(['--gate', 'fixture_file_proof', '--evidence', 'missing-proof.txt'], { cwd: callerDir }));
  const cliPayload = JSON.parse(cli.stdout);
  assert.equal(cli.result, 1);
  assert.equal(cliPayload.satisfied, false);
  assert.match(cliPayload.reason, /evidence file not found/i);
  assert.ok(cliPayload.reason.includes(callerDir));
  assert.match(cliPayload.reason, /absolute path/i);
  assert.equal(gatesEngine.isConditionSatisfied('fixture_file_proof', { cwd: callerDir }), false);

  resetState();
  const mcpPayload = await callMcpSatisfy('fixture_file_proof', 'missing-proof.txt');
  assert.equal(mcpPayload.satisfied, false);
  assert.match(mcpPayload.reason, /evidence file not found/i);
  assert.ok(mcpPayload.reason.includes(callerDir));
  assert.match(mcpPayload.reason, /absolute path/i);
  assert.equal(gatesEngine.isConditionSatisfied('fixture_file_proof', { cwd: callerDir }), false);
});

test('required evidence accepts a relative file from the caller folder', async () => {
  fs.writeFileSync(path.join(callerDir, 'proof.txt'), 'synthetic proof');
  const cli = captureStdout(() => runCli(['--gate', 'fixture_file_proof', '--evidence', 'proof.txt'], { cwd: callerDir }));
  const cliPayload = JSON.parse(cli.stdout);
  assert.equal(cli.result, 0);
  assert.equal(cliPayload.satisfied, true);
  assert.equal(cliPayload.evidenceFile.path, path.join(callerDir, 'proof.txt'));

  resetState();
  const mcpPayload = await callMcpSatisfy('fixture_file_proof', 'proof.txt');
  assert.equal(mcpPayload.satisfied, true);
  assert.equal(mcpPayload.evidenceFile.path, path.join(callerDir, 'proof.txt'));
});

test('conditions without file evidence continue accepting free text', async () => {
  const cli = captureStdout(() => runCli(['--gate', 'fixture_text_proof', '--evidence', 'synthetic free-text proof'], { cwd: callerDir }));
  assert.equal(cli.result, 0);
  assert.equal(JSON.parse(cli.stdout).satisfied, true);

  resetState();
  const mcpPayload = await callMcpSatisfy('fixture_text_proof', 'synthetic free-text proof');
  assert.equal(mcpPayload.satisfied, true);
});

test('a folder, an empty file, an oversized file and free text are refused with the size limit named', () => {
  fs.mkdirSync(path.join(callerDir, 'folder'), { recursive: true });
  fs.writeFileSync(path.join(callerDir, 'empty.txt'), '');
  fs.writeFileSync(path.join(callerDir, 'large.txt'), Buffer.alloc(1024 * 1024 + 1, 'x'));
  for (const evidence of ['folder', 'empty.txt', 'large.txt', 'I checked it']) {
    resetState();
    const result = satisfyGate('fixture_file_proof', evidence, { cwd: callerDir });
    assert.equal(result.satisfied, false, evidence);
    assert.match(result.reason, /non-empty evidence file of 1 MB or less/);
    assert.equal(gatesEngine.isConditionSatisfied('fixture_file_proof', { cwd: callerDir }), false);
  }
});

test('a refused attempt keeps an earlier valid satisfy', () => {
  resetState();
  fs.writeFileSync(path.join(callerDir, 'proof.txt'), 'synthetic proof');
  assert.equal(satisfyGate('fixture_file_proof', 'proof.txt', { cwd: callerDir }).satisfied, true);
  assert.equal(satisfyGate('fixture_file_proof', 'missing-proof.txt', { cwd: callerDir }).satisfied, false);
  assert.equal(gatesEngine.isConditionSatisfied('fixture_file_proof', { cwd: callerDir }), true);
});

test('an unreadable gates config does not stop an ordinary satisfy', () => {
  resetState();
  const brokenPath = path.join(fixtureDir, 'broken-gates.json');
  fs.writeFileSync(brokenPath, '{ not json');
  process.env.THUMBGATE_GATES_CONFIG = brokenPath;
  try {
    assert.equal(satisfyGate('fixture_text_proof', 'synthetic free-text proof', { cwd: callerDir }).satisfied, true);
  } finally {
    process.env.THUMBGATE_GATES_CONFIG = gatesConfigPath;
  }
});

test('a refused attempt writes no override record', () => {
  resetState();
  const overrideAudit = require('../scripts/override-audit');
  const original = overrideAudit.recordOverride;
  const recorded = [];
  overrideAudit.recordOverride = (entry) => { recorded.push(entry.gateId); };
  try {
    satisfyGate('fixture_file_proof', 'missing-proof.txt', { cwd: callerDir });
    assert.deepEqual(recorded, []);
    satisfyGate('fixture_text_proof', 'synthetic free-text proof', { cwd: callerDir });
    assert.deepEqual(recorded, ['fixture_text_proof']);
  } finally {
    overrideAudit.recordOverride = original;
  }
});
