'use strict';
// Crisis finding 2026-12-19: thumbgate-unblock skill told agents to run
// `npx thumbgate unblock <gate> --reason ... --ttl 1h`; tg-sec-agent-self-unblock refused it.
// Skill, gate and deny text must agree.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unblock-agree-'));
process.env.HOME = path.join(root, 'home');
process.env.THUMBGATE_FEEDBACK_DIR = path.join(root, 'feedback');
process.env.THUMBGATE_NO_AUTO_UPDATE = '1';
const { evaluateGateCheck } = require('../scripts/gate-check-core');
const input = (command) => ({ session_id: 's', cwd: root, tool_name: 'Bash', tool_input: { command } });
const decision = async (command) => JSON.parse(await evaluateGateCheck(input(command))).hookSpecificOutput?.permissionDecision;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
test('skill example command passes the gate for a non-hard gate', async () => {
  assert.notEqual(await decision('npx thumbgate unblock task-scope-required --reason "remove agent blocks" --ttl 1h'), 'deny');
});
test('list and help pass', async () => {
  assert.notEqual(await decision('npx thumbgate unblock'), 'deny');
  assert.notEqual(await decision('npx thumbgate unblock --help'), 'deny');
});
test('hard gates stay denied', async () => {
  assert.equal(await decision('thumbgate unblock force-push --reason "deadline"'), 'deny');
  assert.equal(await decision('npx thumbgate unblock tg-sec-persistence --reason "x" --ttl 1h'), 'deny');
});
test('deny hint prints the working override line, not the broken phrase', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'admin-override.js'), 'utf8');
  assert.ok(!src.includes('admin override, go ahead'));
  assert.ok(src.includes('override <gate-id> for 1h: <reason>'));
});
