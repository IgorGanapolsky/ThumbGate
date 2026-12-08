'use strict';

// Cursor hooks answer plain shell reads without loading the gates engine
// (docs/designs/2026-12-08-cursor-hook-fast-path.md), and run the engine with the one-shot hook options.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const gate = require('../scripts/cursor-shell-gate');
const core = require('../scripts/gate-check-core');

const SAFE_ENV = {
  THUMBGATE_HOOK_FAST_PATH: '', THUMBGATE_STRICT_ENFORCEMENT: '', THUMBGATE_FEEDBACK_DIR: os.tmpdir(),
  HOME: os.tmpdir(), THUMBGATE_EXTRA_GATES: path.join(os.tmpdir(), 'tg-no-extra-gates.json'),
};

test('MCP gate: a send still reaches the engine, with the one-shot hook options', async () => {
  let seen = null;
  const out = await gate.runCursorMcpGate(JSON.stringify({ mcp_server_name: 'srv', tool_name: 'send_message', tool_input: '{}' }), {
    env: SAFE_ENV, runAsync: async (input, opts) => { seen = opts; return '{}'; },
  });
  assert.equal(out.permission, 'allow');
  assert.deepEqual(seen, { lexicalLessons: true, skipLessons: true });
});

test('MCP gate: the default budget is 5 s and the env override still wins', () => {
  assert.equal(gate.mcpBudgetMs({}), 5000);
  assert.equal(gate.mcpBudgetMs({ THUMBGATE_CURSOR_MCP_BUDGET_MS: '3000' }), 3000);
});

test('hookRunOptions honours the opt-ins and strict knowledge mode', () => {
  assert.deepEqual(core.hookRunOptions({}), { lexicalLessons: true, skipLessons: true });
  assert.deepEqual(core.hookRunOptions({ THUMBGATE_HOOK_DENSE_LESSONS: '1', THUMBGATE_HOOK_LESSONS: '1' }), { lexicalLessons: false, skipLessons: false });
  assert.equal(core.hookRunOptions({ THUMBGATE_STRICT_KNOWLEDGE_CONFLICT: '1' }).skipLessons, false);
});

test('shell gate: a plain read skips the child process', async () => {
  const read = await gate.runCursorShellGateBudgeted(JSON.stringify({ command: 'ls -la' }), { env: SAFE_ENV, budgetMs: 1 });
  assert.equal(read.permission, 'allow');
  assert.equal(gate.isFallbackVerdict(read), false);
});

test('shell gate: a command that is not a plain read still takes the full check', async () => {
  const out = await gate.runCursorShellGateBudgeted(JSON.stringify({ command: 'git push origin main' }), { env: SAFE_ENV, budgetMs: 1 });
  assert.equal(gate.isFallbackVerdict(out), true);
});

test('Cursor shell inputs that are not plain reads are declined by the fast path', () => {
  const fastPath = require('../scripts/read-only-fast-path');
  const toInput = (command) => ({ tool_name: 'Bash', tool_input: { command }, cwd: os.tmpdir(), thumbgate_host: 'cursor' });
  const env = { ...SAFE_ENV, HOME: os.tmpdir() };
  assert.equal(fastPath.decideReadOnly(toInput('ls -la'), env), '{}');
  for (const command of ['git push origin main', 'cat .env', 'cat ~/.ssh/id_rsa', 'ls > out.txt', 'rm -rf build']) {
    assert.equal(fastPath.decideReadOnly(toInput(command), env), null, command);
  }
  assert.equal(fastPath.decideReadOnly(toInput('ls'), { ...env, THUMBGATE_STRICT_ENFORCEMENT: '1' }), null);
  assert.equal(fastPath.decideReadOnly(toInput('ls'), { ...env, THUMBGATE_HOOK_FAST_PATH: '0' }), null);
});
