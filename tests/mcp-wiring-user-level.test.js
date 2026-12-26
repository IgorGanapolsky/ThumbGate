'use strict';

// 2026-11-30 field report: session start said "RAG wiring: ERROR" because agent-coordination/.mcp.json had no
// thumbgate server, while ~/.claude.json wired it for every folder and recall worked. And doctor had no way to fix it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { wiringReport, applyFix } = require('../scripts/mcp-wiring-doctor');

function setup({ userLevel }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-home-'));
  const project = path.join(home, 'proj');
  fs.mkdirSync(path.join(project, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: { 'agent-kg': { command: 'kg' } } }));
  if (userLevel) fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { thumbgate: { command: 'npx', args: ['-y', 'thumbgate@1.58.2', 'serve'] } } }));
  return { home, project, env: { HOME: home, THUMBGATE_FEEDBACK_DIR: path.join(project, '.thumbgate') } };
}

test('a thumbgate server wired in ~/.claude.json is not an error for the folder', () => {
  const { project, env } = setup({ userLevel: true });
  const report = wiringReport(project, env);
  assert.notEqual(report.overall, 'error');
  assert.equal(report.mcp.userLevel, '~/.claude.json');
  assert.match(report.findings.join('\n'), /thumbgate doctor --fix/);
});

test('with no thumbgate anywhere it is still an error', () => {
  const { project, env } = setup({ userLevel: false });
  assert.equal(wiringReport(project, env).overall, 'error');
});

test('applyFix adds thumbgate, keeps other servers, and never overwrites unreadable JSON', () => {
  const { project } = setup({ userLevel: false });
  applyFix(project);
  const config = JSON.parse(fs.readFileSync(path.join(project, '.mcp.json'), 'utf8'));
  assert.ok(config.mcpServers.thumbgate);
  assert.deepEqual(config.mcpServers['agent-kg'], { command: 'kg' });
  fs.writeFileSync(path.join(project, '.mcp.json'), '{ not json');
  assert.throws(() => applyFix(project), /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(project, '.mcp.json'), 'utf8'), '{ not json');
});

test('thumbgate doctor --fix wires the folder', () => {
  const { project, env } = setup({ userLevel: false });
  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'doctor', '--fix'], {
    cwd: project, env: { ...process.env, ...env, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DOCTOR_NO_PRECISION: '1' }, encoding: 'utf8', timeout: 120000,
  });
  assert.match(run.stderr, /Fixed: added thumbgate to .*\.mcp\.json/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(project, '.mcp.json'), 'utf8')).mcpServers.thumbgate);
});

test('applyFix keeps a private .mcp.json private (Codex review on #5413)', { skip: process.platform === 'win32' }, () => {
  const { project } = setup({ userLevel: false });
  const file = path.join(project, '.mcp.json');
  fs.chmodSync(file, 0o600);
  applyFix(project);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('doctor --fix --json keeps stdout parseable (CodeRabbit review on #5413)', () => {
  const { project, env } = setup({ userLevel: false });
  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'doctor', '--fix', '--json'], {
    cwd: project, env: { ...process.env, ...env, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DOCTOR_NO_PRECISION: '1' }, encoding: 'utf8', timeout: 120000,
  });
  assert.doesNotThrow(() => JSON.parse(run.stdout));
});

test('a Cursor entry in the folder does not hide ~/.claude.json wiring, and a foreign server-stdio.js is not ThumbGate', () => {
  const { home, project, env } = setup({ userLevel: true });
  fs.mkdirSync(path.join(project, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(project, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { thumbgate: { command: 'npx', args: ['thumbgate'] } } }));
  const report = wiringReport(project, env);
  assert.notEqual(report.overall, 'error');
  assert.equal(report.mcp.userLevel, '~/.claude.json');
  fs.rmSync(path.join(project, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { other: { command: 'node', args: ['/opt/other/server-stdio.js'] } } }));
  assert.equal(wiringReport(project, env).overall, 'error');
});

test('a stale world-readable temp file is replaced, never written through (CodeRabbit follow-up on #5413)', { skip: process.platform === 'win32' }, () => {
  const { project } = setup({ userLevel: false });
  const file = path.join(project, '.mcp.json');
  fs.chmodSync(file, 0o600);
  const stale = `${file}.thumbgate-${process.pid}.tmp`;
  fs.writeFileSync(stale, 'old', { mode: 0o644 });
  fs.chmodSync(stale, 0o644);
  applyFix(project);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
