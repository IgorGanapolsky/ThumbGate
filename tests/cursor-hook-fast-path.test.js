'use strict';

// Cursor hooks answer plain reads and read-only MCP calls without loading the gates engine
// (docs/designs/2026-12-08-cursor-hook-fast-path.md), and run the engine with the one-shot hook options.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const gate = require('../scripts/cursor-shell-gate');
const fast = require('../scripts/read-only-fast-path');
const core = require('../scripts/gate-check-core');

const SAFE_ENV = { THUMBGATE_HOOK_FAST_PATH: '', THUMBGATE_STRICT_ENFORCEMENT: '', THUMBGATE_FEEDBACK_DIR: os.tmpdir() };
const FAKE_AWS_KEY = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');

test('isReadOnlyMcpTool: read verbs only, never a name that also writes', () => {
  for (const n of ['mcp__x__get_page', 'mcp__srv__list_tabs', 'mcp__srv__search', 'mcp__a__read-file', 'mcp__a__whoami']) assert.equal(fast.isReadOnlyMcpTool(n), true, n);
  for (const n of ['mcp__x__get_and_send', 'mcp__x__run', 'mcp__x__tabs', 'mcp__x__list_then_delete', 'mcp__x__send_message', 'Read', 'get_page', 'mcp__x']) assert.equal(fast.isReadOnlyMcpTool(n), false, n);
});

test('MCP gate: a read-only call is allowed without running the engine', async () => {
  let called = false;
  const out = await gate.runCursorMcpGate(JSON.stringify({ mcp_server_name: 'srv', tool_name: 'list_tabs', tool_input: '{}' }), {
    env: SAFE_ENV, runAsync: async () => { called = true; return '{}'; },
  });
  assert.equal(out.permission, 'allow');
  assert.equal(called, false);
});

test('MCP gate: a send still reaches the engine, with the one-shot hook options', async () => {
  let seen = null;
  const out = await gate.runCursorMcpGate(JSON.stringify({ mcp_server_name: 'srv', tool_name: 'send_message', tool_input: '{}' }), {
    env: SAFE_ENV, runAsync: async (input, opts) => { seen = opts; return '{}'; },
  });
  assert.equal(out.permission, 'allow');
  assert.deepEqual(seen, { lexicalLessons: true, skipLessons: true });
});

test('MCP gate: a read whose arguments hold a secret goes to the engine', async () => {
  let called = false;
  await gate.runCursorMcpGate(JSON.stringify({ mcp_server_name: 'srv', tool_name: 'get_page', tool_input: JSON.stringify({ q: FAKE_AWS_KEY }) }), {
    env: SAFE_ENV, runAsync: async () => { called = true; return '{}'; },
  });
  assert.equal(called, true);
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
