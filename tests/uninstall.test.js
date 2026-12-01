'use strict';

// `npx thumbgate uninstall` removes ThumbGate's hooks and status line and nothing else.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { uninstall, stripThumbGate, formatReport } = require('../scripts/uninstall');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function world() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-uninstall-')));
  const project = path.join(home, 'proj');
  fs.mkdirSync(project);
  cp.execFileSync('git', ['init', '-q'], { cwd: project });
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_AUTO_UPDATE: '1', THUMBGATE_NO_NUDGE: '1' };
  return { home, project, env, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('keeps other hooks and settings, drops only ThumbGate entries', () => {
  const settings = {
    model: 'opus',
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'node ~/.thumbgate/bin/thumbgate-hook gate-check' }] },
        { matcher: 'Edit', hooks: [{ type: 'command', command: 'my-linter' }, { type: 'command', command: 'npx thumbgate gate-check' }] },
      ],
      Stop: [{ hooks: [{ type: 'command', command: 'npx thumbgate claim-stop-check' }] }],
    },
    statusLine: { type: 'command', command: 'npx thumbgate statusline-render' },
  };
  settings.mcpServers = { thumbgate: { command: 'npx', args: ['thumbgate', 'serve'] }, other: { command: 'other-mcp' } };
  const { next, removed } = stripThumbGate(settings);
  assert.equal(removed.length, 5);
  assert.deepEqual(next.mcpServers, { other: { command: 'other-mcp' } });
  delete next.mcpServers;
  assert.deepEqual(next, {
    model: 'opus',
    hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'my-linter' }] }] },
  });
  assert.equal(settings.statusLine.command, 'npx thumbgate statusline-render', 'input is not mutated');
});

test('uninstall reverses a real init, and --dry-run changes nothing', () => {
  const w = world();
  try {
    const init = cp.spawnSync(process.execPath, [CLI, 'init', '--agent', 'claude'], { cwd: w.project, env: w.env, encoding: 'utf8', timeout: 180000 });
    assert.equal(init.status, 0, init.stderr);
    const settingsPath = path.join(w.home, '.claude', 'settings.json');
    const before = fs.readFileSync(settingsPath, 'utf8');
    assert.match(before, /gate-check/);

    const dry = uninstall({ dryRun: true, home: w.home, projectDir: w.project });
    assert.ok(dry.changes.length >= 1);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), before, 'dry run writes nothing');
    assert.match(formatReport(dry), /Would remove/);

    const res = cp.spawnSync(process.execPath, [CLI, 'uninstall'], { cwd: w.project, env: w.env, encoding: 'utf8', timeout: 60000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Removed from/);
    assert.match(res.stdout, /Restart Claude Code/);
    const after = fs.readFileSync(settingsPath, 'utf8');
    assert.doesNotMatch(after, /thumbgate|cli\.js/i, after);
    const mcp = path.join(w.project, '.mcp.json');
    if (fs.existsSync(mcp)) assert.doesNotMatch(fs.readFileSync(mcp, 'utf8'), /thumbgate/i, 'the MCP server cannot re-wire the hooks');

    const again = uninstall({ home: w.home, projectDir: w.project });
    assert.equal(again.changes.length, 0, 'a second run finds nothing');
  } finally {
    w.done();
  }
});

test('a settings file that is not JSON is reported and left alone', () => {
  const w = world();
  try {
    const file = path.join(w.home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ not json');
    const result = uninstall({ home: w.home, projectDir: w.project });
    assert.match(result.changes[0].error, /not valid JSON/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  } finally {
    w.done();
  }
});

test('an agent cannot run thumbgate uninstall; a dry run is allowed', () => {
  const w = world();
  try {
    const verdict = (command) => {
      const res = cp.spawnSync(process.execPath, [CLI, 'gate-check'], {
        cwd: w.project, env: w.env, encoding: 'utf8', timeout: 60000,
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
      });
      return /"permissionDecision":"deny"/.test(res.stdout) ? 'deny' : 'allow';
    };
    assert.equal(verdict('npx thumbgate uninstall'), 'deny');
    assert.equal(verdict('npx -y thumbgate@latest uninstall'), 'deny');
    assert.equal(verdict('npx thumbgate uninstall --dry-run'), 'allow');
    assert.equal(verdict('echo "run thumbgate uninstall yourself"'), 'allow');
  } finally {
    w.done();
  }
});
