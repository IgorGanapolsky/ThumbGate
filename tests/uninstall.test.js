'use strict';

// `npx thumbgate uninstall` removes ThumbGate's hooks and status line and nothing else.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { uninstall, stripThumbGate, formatReport, candidateFiles, launchesThumbGate, runUninstall } = require('../scripts/uninstall');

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

    const refused = cp.spawnSync(process.execPath, [CLI, 'uninstall'], { cwd: w.project, env: w.env, encoding: 'utf8', timeout: 60000, input: '' });
    assert.equal(refused.status, 1, 'no terminal and no --yes: refuse');
    assert.match(refused.stdout, /Would remove/);
    assert.match(refused.stdout, /Nothing was removed/);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), before, 'a refused uninstall writes nothing');

    const res = cp.spawnSync(process.execPath, [CLI, 'uninstall', '--yes'], { cwd: w.project, env: w.env, encoding: 'utf8', timeout: 60000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Removed from/);
    assert.match(res.stdout, /Reinstall any time: curl .*install\.sh/);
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

test('the question defaults to No; only y removes', async () => {
  const { runUninstall } = require('../scripts/uninstall');
  const w = world();
  try {
    const file = path.join(w.home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const settings = { hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] }] } };
    fs.writeFileSync(file, JSON.stringify(settings));
    const before = fs.readFileSync(file, 'utf8');
    const sink = { chunks: [], write(t) { this.chunks.push(t); } };
    const tty = { isTTY: true };
    for (const answer of ['', 'n', 'maybe']) {
      const r = await runUninstall({ argv: ['x', 'uninstall'], home: w.home, projectDir: w.project, stdin: tty, stdout: sink, ask: async () => answer });
      assert.equal(r.removed, false, `answer "${answer}" must not remove`);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    }
    const yes = await runUninstall({ argv: ['x', 'uninstall'], home: w.home, projectDir: w.project, stdin: tty, stdout: sink, ask: async () => 'y' });
    assert.equal(yes.removed, true);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /thumbgate/);
    assert.match(sink.chunks.join(''), /Reinstall any time/);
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

test('an MCP server is ThumbGate only by its name or launcher, never by an unrelated path', () => {
  assert.ok(launchesThumbGate({ command: 'sh', args: ['-lc', 'exec ~/.thumbgate/runtime/node_modules/.bin/thumbgate serve'] }));
  assert.ok(launchesThumbGate({ command: 'npx', args: ['-y', 'thumbgate@latest', 'serve'] }));
  assert.ok(launchesThumbGate({ command: 'node', args: ['adapters/mcp/server-stdio.js'] }));
  assert.ok(!launchesThumbGate({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/home/user/ThumbGate'] }));
  assert.ok(!launchesThumbGate({ command: 'node', args: ['server.js'], env: { NOTES: 'thumbgate' }, cwd: '/home/user/ThumbGate' }));
  const { next, removed } = stripThumbGate({
    mcpServers: {
      files: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/home/user/ThumbGate'] },
      guard: { command: 'npx', args: ['-y', 'thumbgate', 'serve'] },
    },
  });
  assert.deepEqual(Object.keys(next.mcpServers), ['files']);
  assert.deepEqual(removed, ['mcpServers.guard']);
});

test('the user-level Cursor hooks file that init --agent cursor writes is a candidate', () => {
  const files = candidateFiles({ home: '/h', projectDir: '/p' });
  assert.ok(files.includes(path.join('/h', '.cursor', 'hooks.json')));
});

test('the self-protection gate exempts only the exact --dry-run argument', () => {
  const gates = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8'));
  const gate = (gates.gates || gates).find((g) => g && typeof g.pattern === 'string' && g.pattern.includes('uninstall\\b'));
  assert.ok(gate, 'the self-protection gate covers thumbgate uninstall');
  const re = new RegExp(gate.pattern);
  assert.ok(re.test('npx thumbgate uninstall'));
  assert.ok(re.test('npx thumbgate uninstall --dry-run=false'), 'a look-alike flag does not exempt the real uninstall');
  assert.ok(re.test('npx thumbgate uninstall --dry-runx'));
  assert.ok(!re.test('npx thumbgate uninstall --dry-run'));
});

test('Findings 8-10: uninstall removes Kiro hooks/MCP/steering, removes ThumbGate LaunchAgents, and places a no-op exit-0 hook stub', () => {
  const w = world();
  try {
    // Seed Kiro hooks, MCP (with a non-ThumbGate server preserved), and steering
    const kiroHooksDir = path.join(w.home, '.kiro', 'hooks');
    const kiroMcpPath = path.join(w.project, '.kiro', 'settings', 'mcp.json');
    const kiroSteeringPath = path.join(w.project, '.kiro', 'steering', 'thumbgate.md');
    fs.mkdirSync(kiroHooksDir, { recursive: true });
    fs.mkdirSync(path.dirname(kiroMcpPath), { recursive: true });
    fs.mkdirSync(path.dirname(kiroSteeringPath), { recursive: true });
    fs.writeFileSync(path.join(kiroHooksDir, 'thumbgate.json'), '{}');
    fs.writeFileSync(path.join(kiroHooksDir, 'thumbgate-pretool-bridge.cjs'), '// bridge');
    fs.writeFileSync(path.join(kiroHooksDir, 'other-hook.json'), '{}');
    fs.writeFileSync(kiroMcpPath, JSON.stringify({
      mcpServers: {
        thumbgate: { command: 'npx', args: ['-y', 'thumbgate', 'serve'] },
        keepme: { command: 'node', args: ['other.js'] },
      },
    }));
    fs.writeFileSync(kiroSteeringPath, '# ThumbGate steering');

    // Seed ThumbGate + unrelated LaunchAgents
    const laDir = path.join(w.home, 'Library', 'LaunchAgents');
    fs.mkdirSync(laDir, { recursive: true });
    const tgPlist = path.join(laDir, 'com.thumbgate.daily-publish.plist');
    const otherPlist = path.join(laDir, 'com.example.other.plist');
    fs.writeFileSync(tgPlist, '<plist/>');
    fs.writeFileSync(otherPlist, '<plist/>');

    // Seed local hook runner
    const hookRunner = path.join(w.home, '.thumbgate', 'bin', 'thumbgate-hook');
    fs.mkdirSync(path.dirname(hookRunner), { recursive: true });
    fs.writeFileSync(hookRunner, '#!/bin/sh\nexit 2\n', { mode: 0o755 });

    // Dry run previews everything without mutating
    const dry = uninstall({ dryRun: true, home: w.home, projectDir: w.project });
    assert.ok(dry.noopStubPlaced);
    assert.ok(dry.changes.some((c) => c.file === path.join(kiroHooksDir, 'thumbgate.json')));
    assert.ok(dry.changes.some((c) => c.file === tgPlist));
    assert.ok(dry.changes.some((c) => c.file === hookRunner));
    assert.ok(fs.existsSync(path.join(kiroHooksDir, 'thumbgate.json')));
    assert.ok(fs.existsSync(tgPlist));

    // Real uninstall removes Kiro files, ThumbGate plist, strips Kiro MCP, preserves unrelated files, and stubs hook runner
    const res = uninstall({ home: w.home, projectDir: w.project });
    assert.ok(res.noopStubPlaced);
    assert.ok(!fs.existsSync(path.join(kiroHooksDir, 'thumbgate.json')));
    assert.ok(!fs.existsSync(path.join(kiroHooksDir, 'thumbgate-pretool-bridge.cjs')));
    assert.ok(fs.existsSync(path.join(kiroHooksDir, 'other-hook.json')), 'unrelated Kiro hook preserved');
    assert.ok(!fs.existsSync(kiroSteeringPath));
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(kiroMcpPath, 'utf8')).mcpServers), ['keepme']);
    assert.ok(!fs.existsSync(tgPlist));
    assert.ok(fs.existsSync(otherPlist), 'unrelated LaunchAgent preserved');

    // Running the no-op stub exits 0 so active sessions never fail before restart
    const stubRun = cp.spawnSync(hookRunner, ['gate-check'], { encoding: 'utf8' });
    assert.equal(stubRun.status, 0);
    assert.match(formatReport(res), /no-op exit-0 stub/);

    // Second run is idempotent (finds nothing)
    const second = uninstall({ home: w.home, projectDir: w.project });
    assert.equal(second.changes.length, 0);
  } finally {
    w.done();
  }
});

test('uninstall removes the Gemini CLI and Antigravity hooks and keeps the user\'s own', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-uninstall-google-')));
  try {
    const mine = { matcher: 'write_file', hooks: [{ type: 'command', command: './my-lint.sh' }] };
    const ours = { hooks: [{ type: 'command', command: 'thumbgate-hook gate-check' }] };
    const gemini = path.join(home, '.gemini', 'settings.json');
    const antigravity = path.join(home, '.gemini', 'config', 'hooks.json');
    fs.mkdirSync(path.dirname(antigravity), { recursive: true });
    fs.writeFileSync(gemini, JSON.stringify({ theme: 'x', hooks: { BeforeTool: [mine, ours], BeforeAgent: [ours] } }));
    fs.writeFileSync(antigravity, JSON.stringify({ 'my-linter': { PostToolUse: [mine] }, thumbgate: { PreToolUse: [ours] } }));
    uninstall({ home, projectDir: home });
    assert.deepEqual(JSON.parse(fs.readFileSync(gemini, 'utf8')), { theme: 'x', hooks: { BeforeTool: [mine] } });
    assert.deepEqual(JSON.parse(fs.readFileSync(antigravity, 'utf8')), { 'my-linter': { PostToolUse: [mine] } });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('AGENT-5267 T7: --agent kiro removes only Kiro files and leaves Claude, Codex, LaunchAgents, and hook runner intact', async () => {
  const w = world();
  try {
    const kiroHook = path.join(w.home, '.kiro', 'hooks', 'thumbgate.json');
    const kiroSteering = path.join(w.home, '.kiro', 'steering', 'thumbgate-lessons.md');
    const claudeSettings = path.join(w.home, '.claude', 'settings.json');
    const codexToml = path.join(w.home, '.codex', 'config.toml');
    const laDir = path.join(w.home, 'Library', 'LaunchAgents');
    const cliPlist = path.join(laDir, 'com.thumbgate.daily-publish.plist');
    const personalPlist = path.join(laDir, 'com.iganapolsky.thumbgate.youtube-daily.plist');
    const hookRunner = path.join(w.home, '.thumbgate', 'bin', 'thumbgate-hook');
    for (const f of [kiroHook, kiroSteering, claudeSettings, codexToml, cliPlist, personalPlist, hookRunner]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
    }
    fs.writeFileSync(kiroHook, '{"version":"v1","hooks":[]}');
    fs.writeFileSync(kiroSteering, '# ThumbGate lessons');
    fs.writeFileSync(claudeSettings, JSON.stringify({ hooks: { PreToolUse: [{ command: 'thumbgate gate-check' }] } }));
    fs.writeFileSync(codexToml, '[mcp_servers.thumbgate]\ncommand = "thumbgate"\n');
    fs.writeFileSync(cliPlist, '<plist/>');
    fs.writeFileSync(personalPlist, '<plist/>');
    fs.writeFileSync(hookRunner, '#!/bin/sh\necho real-runner\n', { mode: 0o755 });

    let out = '';
    const bad = await runUninstall({ argv: ['node', 'cli', 'uninstall', '--agent', 'bogus'], home: w.home, projectDir: w.project, stdout: { write: (s) => { out += s; } } });
    assert.equal(bad.code, 1);
    assert.match(out, /Unknown --agent "bogus"/);

    for (const badArgv of [
      ['node', 'cli', 'uninstall', '--agent'],
      ['node', 'cli', 'uninstall', '--agent', '--yes'],
      ['node', 'cli', 'uninstall', '--agent='],
      ['node', 'cli', 'uninstall', '--agent', ','],
      ['node', 'cli', 'uninstall', '--agent', 'constructor'],
      ['node', 'cli', 'uninstall', '--agent', '__proto__'],
    ]) {
      let errOut = '';
      const r = await runUninstall({ argv: badArgv, home: w.home, projectDir: w.project, stdout: { write: (s) => { errOut += s; } } });
      assert.equal(r.code, 1, badArgv.join(' '));
      assert.equal(r.removed, false, badArgv.join(' '));
      assert.match(errOut, /Missing value for --agent|Unknown --agent/, badArgv.join(' '));
    }

    // Shared .mcp.json stays untouched during --agent claude, and project-local Antigravity hooks are cleaned during --agent antigravity
    const sharedMcp = path.join(w.project, '.mcp.json');
    const agProjectHooks = path.join(w.project, '.agents', 'hooks.json');
    fs.mkdirSync(path.dirname(agProjectHooks), { recursive: true });
    fs.writeFileSync(sharedMcp, JSON.stringify({ mcpServers: { thumbgate: { command: 'thumbgate', args: ['serve'] } } }));
    fs.writeFileSync(agProjectHooks, JSON.stringify({ thumbgate: { PreToolUse: [{ hooks: [{ type: 'command', command: 'thumbgate-hook gate-check' }] }] } }));
    const claudeOnly = uninstall({ home: w.home, projectDir: w.project, agents: ['claude'], dryRun: true });
    assert.equal(claudeOnly.changes.some((c) => c.file === sharedMcp), false, 'shared .mcp.json preserved on --agent claude');
    const agOnly = uninstall({ home: w.home, projectDir: w.project, agents: ['antigravity'] });
    assert.equal(agOnly.changes.some((c) => c.file === agProjectHooks), true, 'project-local .agents/hooks.json cleaned on --agent antigravity');
    assert.deepEqual(JSON.parse(fs.readFileSync(agProjectHooks, 'utf8')), {});

    out = '';
    const scoped = await runUninstall({ argv: ['node', 'cli', 'uninstall', '--agent', 'kiro', '--yes'], home: w.home, projectDir: w.project, stdout: { write: (s) => { out += s; } } });
    assert.equal(scoped.code, 0);
    assert.equal(scoped.removed, true);
    assert.equal(fs.existsSync(kiroHook), false, 'Kiro hook removed');
    assert.equal(fs.existsSync(kiroSteering), false, 'Kiro steering removed');
    assert.match(fs.readFileSync(claudeSettings, 'utf8'), /thumbgate gate-check/, 'Claude hook preserved');
    assert.match(fs.readFileSync(codexToml, 'utf8'), /mcp_servers\.thumbgate/, 'Codex MCP preserved');
    assert.equal(fs.existsSync(cliPlist), true, 'CLI LaunchAgent preserved during --agent kiro');
    assert.equal(fs.existsSync(personalPlist), true, 'personal LaunchAgent preserved during --agent kiro');
    assert.match(fs.readFileSync(hookRunner, 'utf8'), /real-runner/, 'hook runner not stubbed during scoped uninstall');

    const fullDefault = uninstall({ home: w.home, projectDir: w.project });
    assert.equal(fs.existsSync(cliPlist), false, 'CLI com.thumbgate.* plist removed on full uninstall');
    assert.equal(fs.existsSync(personalPlist), true, 'personal com.iganapolsky.thumbgate.* routine preserved by default');
    assert.equal(fullDefault.keptRoutines.length, 1);
    assert.match(formatReport(fullDefault), /Kept 1 personal LaunchAgent routine/);

    const fullWithRoutines = uninstall({ home: w.home, projectDir: w.project, includeRoutines: true });
    assert.equal(fs.existsSync(personalPlist), false, '--include-routines removes personal routines when requested');
    assert.equal(fullWithRoutines.keptRoutines.length, 0);
  } finally {
    w.done();
  }
});
