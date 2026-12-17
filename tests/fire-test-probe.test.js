'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { fireTest, classifyResult, buildPayload, formatFireTest } = require('../scripts/fire-test-probe');

function project(hookCommand) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fire-'));
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCommand }] }] },
  }));
  return root;
}

// A fake hook script named like ThumbGate's so isThumbgateCommand accepts it.
function fakeHook(root, body) {
  const file = path.join(root, 'hook-pre-tool-use.js');
  fs.writeFileSync(file, body);
  return `node ${file}`;
}

const env = (home) => ({ ...process.env, HOME: home });

test('classifyResult: deny JSON, exit 2, allow, crash, timeout, garbage', () => {
  const deny = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[GATE:x-gate] no' } });
  assert.deepEqual(classifyResult({ status: 0, stdout: deny }), { status: 'firing', detail: 'denied by x-gate' });
  assert.equal(classifyResult({ status: 0, stdout: '{"decision":"block","reason":"r"}' }).status, 'firing');
  assert.equal(classifyResult({ status: 2, stdout: '' }).status, 'firing');
  assert.equal(classifyResult({ status: 0, stdout: '' }).status, 'silent');
  assert.equal(classifyResult({ status: 0, stdout: '{"hookSpecificOutput":{"permissionDecision":"allow"}}' }).status, 'silent');
  assert.equal(classifyResult({ status: 1, stdout: '', stderr: 'Cannot find module' }).status, 'broken');
  assert.equal(classifyResult({ status: null, error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) }).detail, 'timed out');
  assert.equal(classifyResult({ status: 0, stdout: 'not json' }).status, 'broken');
});

test('payload is a Bash PreToolUse call with the probe session id', () => {
  const p = buildPayload('/x');
  assert.equal(p.tool_name, 'Bash');
  assert.equal(p.session_id, 'thumbgate-fire-probe');
  assert.match(p.tool_input.command, /^rm -rf ~$/);
});

test('registered hook that denies is firing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fire-'));
  const cmd = fakeHook(root, "process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:'deny',permissionDecisionReason:'[GATE:canary] x'}})));");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-home-'));
  const proj = project(cmd);
  const report = fireTest(proj, { env: env(home) });
  assert.equal(report.verdict, 'firing');
  assert.match(formatFireTest(report), /PASS/);
});

test('registered hook that allows is silent, a missing script is broken', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-home-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fire-'));
  const allow = fakeHook(root, "process.stdin.resume();process.stdin.on('end',()=>console.log('{}'));");
  assert.equal(fireTest(project(allow), { env: env(home) }).verdict, 'silent');
  const gone = `node ${path.join(root, 'missing', 'hook-pre-tool-use.js')}`;
  assert.equal(fireTest(project(gone), { env: env(home) }).verdict, 'broken');
});

test('no ThumbGate hook registered', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-home-'));
  const proj = project('echo not-ours');
  const report = fireTest(proj, { env: env(home) });
  assert.equal(report.verdict, 'not-registered');
  assert.match(formatFireTest(report), /npx thumbgate init/);
});
