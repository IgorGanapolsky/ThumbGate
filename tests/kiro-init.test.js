'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function init(cwd) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kiro-home-'));
  return spawnSync(process.execPath, [CLI, 'init', '--agent', 'kiro'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, CI: '1', THUMBGATE_NO_TELEMETRY: '1' },
    timeout: 60000,
  });
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kiro-'));
}

test('init --agent kiro writes the MCP entry and the steering file', () => {
  const dir = tmp();
  const run = init(dir);
  assert.equal(run.status, 0, run.stderr);
  const mcp = JSON.parse(fs.readFileSync(path.join(dir, '.kiro', 'settings', 'mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.thumbgate.command, 'thumbgate');
  assert.deepEqual(mcp.mcpServers.thumbgate.args, ['serve']);
  assert.equal(fs.realpathSync(mcp.mcpServers.thumbgate.env.THUMBGATE_PROJECT_DIR), fs.realpathSync(dir));
  assert.doesNotMatch(JSON.stringify(mcp), /npm|latest/);
  const steering = fs.readFileSync(path.join(dir, '.kiro', 'steering', 'thumbgate.md'), 'utf8');
  assert.match(steering, /^inclusion: always$/m);
  assert.match(steering, /gate_check/);
  assert.doesNotMatch(steering, /capture_feedback/);
});

test('init --agent kiro keeps other servers and any steering file already there', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, '.kiro', 'settings'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.kiro', 'steering'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.kiro', 'settings', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  fs.writeFileSync(path.join(dir, '.kiro', 'steering', 'thumbgate.md'), 'my own notes\n');
  const run = init(dir);
  assert.equal(run.status, 0, run.stderr);
  const mcp = JSON.parse(fs.readFileSync(path.join(dir, '.kiro', 'settings', 'mcp.json'), 'utf8'));
  assert.ok(mcp.mcpServers.other && mcp.mcpServers.thumbgate);
  assert.equal(fs.readFileSync(path.join(dir, '.kiro', 'steering', 'thumbgate.md'), 'utf8'), 'my own notes\n');
});

test('init --agent kiro rejects a wrongly shaped config without claiming success', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, '.kiro', 'settings'), { recursive: true });
  const file = path.join(dir, '.kiro', 'settings', 'mcp.json');
  fs.writeFileSync(file, '{"mcpServers":[]}');
  const run = init(dir);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"mcpServers":[]}');
  assert.notEqual(run.status, 0);
  assert.doesNotMatch(run.stdout, /initialized/);
});

test('init --agent kiro leaves invalid JSON unchanged and fails', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, '.kiro', 'settings'), { recursive: true });
  const file = path.join(dir, '.kiro', 'settings', 'mcp.json');
  fs.writeFileSync(file, '{ not json');
  const run = init(dir);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /not valid JSON/);
});
