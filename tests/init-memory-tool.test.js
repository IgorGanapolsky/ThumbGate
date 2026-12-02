'use strict';

// `thumbgate init` offers Claude's memory tool with one yes: --memory-tool turns it on in .mcp.json,
// a non-terminal run never asks (so CI and pipes stay off), and a later re-init keeps the setting.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function runInit(cwd, home, extra = []) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', CI: '1' };
  for (const k of ['PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR', 'THUMBGATE_MEMORY_TOOL']) delete env[k];
  return spawnSync(process.execPath, [CLI, 'init', '--agent', 'claude-code', ...extra], { cwd, env, encoding: 'utf8', timeout: 60_000 });
}

function mcpEntry(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')).mcpServers.thumbgate;
}

test('init --memory-tool turns the memory tool on in .mcp.json, and re-init keeps it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-mem-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-home-'));
  const first = runInit(dir, home, ['--memory-tool']);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Memory tool: on/);
  assert.equal(mcpEntry(dir).env.THUMBGATE_MEMORY_TOOL, '1');

  // A stale launcher gets refreshed on re-init; the env must survive that.
  const file = path.join(dir, '.mcp.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.mcpServers.thumbgate.args = ['old-launcher.js'];
  fs.writeFileSync(file, JSON.stringify(cfg));
  const again = runInit(dir, home);
  assert.equal(again.status, 0, again.stderr);
  assert.notDeepEqual(mcpEntry(dir).args, ['old-launcher.js']);
  assert.equal(mcpEntry(dir).env.THUMBGATE_MEMORY_TOOL, '1');
});

test('init --agent cursor --memory-tool turns it on in .cursor/mcp.json too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-mem-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-home-'));
  fs.mkdirSync(path.join(dir, '.cursor'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', CI: '1' };
  for (const k of ['PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR', 'THUMBGATE_MEMORY_TOOL']) delete env[k];
  const res = spawnSync(process.execPath, [CLI, 'init', '--agent', 'cursor', '--memory-tool'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(res.status, 0, res.stderr);
  const cursor = JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'mcp.json'), 'utf8')).mcpServers.thumbgate;
  assert.equal(cursor.env.THUMBGATE_MEMORY_TOOL, '1');
  assert.equal(mcpEntry(dir).env.THUMBGATE_MEMORY_TOOL, '1');
});

test('init without the flag off a terminal never asks and leaves the memory tool off', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-mem-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-home-'));
  const res = runInit(dir, home);
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /memory tool \(notes/);
  assert.ok(!(mcpEntry(dir).env && mcpEntry(dir).env.THUMBGATE_MEMORY_TOOL));
});

test('init --help lists the memory tool flags', () => {
  const res = spawnSync(process.execPath, [CLI, 'init', '--help'], { encoding: 'utf8' });
  assert.match(res.stdout, /--memory-tool/);
  assert.match(res.stdout, /--no-memory-tool/);
});
