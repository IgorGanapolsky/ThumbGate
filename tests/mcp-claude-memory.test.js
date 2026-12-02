'use strict';

// Opt-in claude_memory MCP tool: the memory tool handler served over local stdio (THUMBGATE_MEMORY_TOOL=1).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stdio = require('../adapters/mcp/server-stdio');

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  const restore = () => { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
  return Promise.resolve().then(fn).finally(restore);
}

test('off by default: not listed and refused', () => withEnv({ THUMBGATE_MEMORY_TOOL: undefined }, async () => {
  assert.equal(stdio.OPT_IN_TOOLS.claude_memory, 'THUMBGATE_MEMORY_TOOL');
  assert.ok(!stdio.getExposedTools().some((t) => t.name === 'claude_memory'));
  await assert.rejects(stdio.callTool('claude_memory', { command: 'view', path: '/memories' }), /THUMBGATE_MEMORY_TOOL=1/);
}));

test('on: listed locally, never on the hosted endpoint, and round-trips a note with secrets redacted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-mem-'));
  return withEnv({ THUMBGATE_MEMORY_TOOL: '1', THUMBGATE_MEMORY_DIR: dir }, async () => {
    assert.ok(stdio.getExposedTools().some((t) => t.name === 'claude_memory'));
    assert.ok(!stdio.getExposedTools(undefined, { hosted: true }).some((t) => t.name === 'claude_memory'));
    assert.ok(stdio.LOCAL_ONLY_TOOLS.has('claude_memory'));
    const fakeToken = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // built at runtime so secret scanners skip the fixture
    const created = await stdio.callTool('claude_memory', { command: 'create', path: '/memories/progress.md', file_text: `Step 2 done. token=${fakeToken}\n` });
    assert.ok(!created.isError, JSON.stringify(created));
    const viewed = await stdio.callTool('claude_memory', { command: 'view', path: '/memories/progress.md' });
    const text = viewed.content.map((c) => c.text).join('\n');
    assert.match(text, /Step 2 done/);
    assert.ok(!text.includes(fakeToken));
    assert.ok(fs.existsSync(path.join(dir, 'progress.md')));
    const escape = await stdio.callTool('claude_memory', { command: 'create', path: '/memories/../outside.md', file_text: 'x' });
    assert.equal(escape.isError, true);
    assert.ok(!fs.existsSync(path.join(path.dirname(dir), 'outside.md')));
  });
});

test('default root follows the selected project (THUMBGATE_PROJECT_DIR), not the launcher cwd', () => {
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mem-a-'));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mem-b-'));
  const run = (projectDir) => withEnv({ THUMBGATE_MEMORY_TOOL: '1', THUMBGATE_MEMORY_DIR: undefined, THUMBGATE_PROJECT_DIR: projectDir, CLAUDE_PROJECT_DIR: undefined }, () =>
    stdio.callTool('claude_memory', { command: 'create', path: '/memories/scope.md', file_text: `project ${path.basename(projectDir)}\n` }));
  return run(projA).then(() => run(projB)).then(() => {
    assert.match(fs.readFileSync(path.join(projA, '.thumbgate', 'memories', 'scope.md'), 'utf8'), new RegExp(path.basename(projA)));
    assert.match(fs.readFileSync(path.join(projB, '.thumbgate', 'memories', 'scope.md'), 'utf8'), new RegExp(path.basename(projB)));
  });
});
