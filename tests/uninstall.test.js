'use strict';

// `npx thumbgate uninstall` removes ThumbGate's hooks and status line and nothing else.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { uninstall, stripThumbGate, formatReport, candidateFiles, launchesThumbGate } = require('../scripts/uninstall');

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

test('source hooks belong to this CLI, even in a checkout with a neutral name', () => {
  // Simulate the RWX checkout path independently of the host checkout's name.
  const w = world();
  try {
    const root = path.join(w.home, 'ci checkout');
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    // Keep this mock checkout independent of the parent directory's module type.
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs","version":"1.2.3"}');
    for (const name of ['uninstall.js', 'published-cli.js', 'hook-runtime.js', 'install-shim.js', 'mcp-config.js', 'auto-wire-hooks.js']) {
      fs.copyFileSync(path.join(__dirname, '..', 'scripts', name), path.join(root, 'scripts', name));
    }
    const local = require(path.join(root, 'scripts', 'uninstall.js'));
    const cli = 'node ' + JSON.stringify(path.join(root, 'bin', 'cli.js'));
    const foreign = [
      { command: 'node "/somewhere/else/bin/cli.js" gate-check' },
      { command: 'node "/projects/ThumbGate/bin/linter.js" gate-check' },
      { command: 'echo npx thumbgate gate-check' },
      { command: 'npx thumbgate-helper gate-check' },
      { command: cli + ' gate-check && my-linter' },
      { command: cli + ' other' },
    ];
    const settings = {
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ command: cli + ' gate-check' }, ...foreign] }],
        Stop: [{ hooks: [{ command: cli + ' verify-stop' }] }],
        beforeShellExecution: [{ command: 'node ' + JSON.stringify(path.join(root, 'scripts', 'cursor-shell-gate.js')) }],
        preToolUse: [{ command: cli + ' cursor-pretool --shell-only' }],
      },
      statusLine: { command: cli + ' statusline-render' },
    };
    const { next, removed } = local.stripThumbGate(settings);
    assert.equal(removed.length, 5);
    assert.deepEqual(next, { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: foreign }] } });
    assert.deepEqual(local.stripThumbGate(next).removed, []);
  } finally {
    w.done();
  }
});

test('another checkout is recognized by its package, without loading its code', () => {
  const w = world();
  try {
    const hooks = [];
    for (const [folder, name] of [['another checkout', 'thumbgate'], ['ThumbGate', 'other-tool']]) {
      const root = path.join(w.home, folder);
      fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, bin: { [name]: 'bin/cli.js' } }));
      fs.writeFileSync(path.join(root, 'bin', 'cli.js'), 'throw new Error("must not run")');
      const cli = 'node ' + JSON.stringify(path.join(root, 'bin', 'cli.js'));
      hooks.push({ command: cli + ' gate-check' }, { command: cli + ' session-start' });
    }
    const single = stripThumbGate({ hooks: { Stop: [hooks[0]] } });
    assert.deepEqual(single.next, {});
    assert.equal(single.removed.length, 1);
    const { next, removed } = stripThumbGate({ hooks: { Stop: hooks } });
    assert.equal(removed.length, 2);
    assert.deepEqual(next.hooks.Stop, hooks.slice(2));
  } finally {
    w.done();
  }
});

test('a moved checkout leaves a recognizable group, while a lone generic launcher stays', () => {
  const w = world();
  try {
    const launcher = (root) => 'node ' + JSON.stringify(path.join(w.home, root, 'bin', 'cli.js'));
    const old = launcher('old checkout');
    const lone = launcher('unrelated');
    const keep = [{ command: lone + ' gate-check' }, { command: old + ' other' }, { command: old + ' gate-check && echo keep' }];
    const settings = {
      hooks: {
        PreToolUse: [{ hooks: [{ command: old + ' gate-check' }, ...keep] }],
        SessionStart: [{ command: old + ' session-start' }],
        Stop: [{ command: launcher('ThumbGate') + ' claim-stop-check' }],
      },
      statusLine: { command: old + ' statusline-render' },
    };
    const { next, removed } = stripThumbGate(settings);
    assert.equal(removed.length, 4);
    const file = path.join(w.home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify(settings));
    const report = uninstall({ home: w.home, projectDir: w.project });
    assert.deepEqual(report.unconfirmed, [file]);
    assert.match(formatReport(report), /Kept an unverified hook/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), next);
    assert.deepEqual(next, { hooks: { PreToolUse: [{ hooks: keep }] } });
    assert.deepEqual(stripThumbGate(next).removed, []);
  } finally {
    w.done();
  }
});

test('the uninstall matcher covers every registered portable and Cursor subcommand', () => {
  const { hookSubcommands } = require('../scripts/hook-runtime');
  const { CURSOR_LOOP_HOOKS } = require('../scripts/auto-wire-hooks');
  const subcommands = [...hookSubcommands, ...CURSOR_LOOP_HOOKS.map((spec) => spec.subcommand)];
  assert.ok(subcommands.includes('gate-check'));
  assert.ok(subcommands.includes('verify-stop'));
  const commands = subcommands.map((name) => ({ command: 'npx thumbgate ' + name }));
  const { removed } = stripThumbGate({ hooks: { Stop: commands } });
  assert.equal(removed.length, commands.length);
});

test('keeps unrelated status lines and recognizes the shim, pinned package and portable hooks', () => {
  const { publishedCliShellCommand } = require('../scripts/published-cli');
  const shim = path.join(os.homedir(), '.thumbgate', 'bin', 'thumbgate-hook');
  const statusLine = { command: 'node "/projects/ThumbGate/bin/status.js" statusline-render' };
  const hooks = [
    { command: 'node "/old/cache/node_modules/thumbgate/scripts/cursor-shell-gate.js"' },
    { command: publishedCliShellCommand('1.2.3', ['cursor-stop'], { prefixDir: path.join(os.homedir(), '.thumbgate', 'runtime') }) },
    { command: JSON.stringify(shim) + ' cursor-gate' },
    { command: 'npx --yes thumbgate@1.2.3 cursor-record' },
    { command: publishedCliShellCommand('1.2.3', ['cursor-pretool']) + ' --shell-only' },
  ];
  const { next, removed } = stripThumbGate({ hooks: { beforeShellExecution: hooks }, statusLine });
  assert.equal(removed.length, 5);
  assert.deepEqual(next, { statusLine });
});

test('removes pinned legacy hooks only for the known interpreter and package', () => {
  const cursor = JSON.stringify('C:\\cache\\node_modules\\thumbgate\\scripts\\cursor-shell-gate.js');
  const unrelated = [
    { command: 'bash ' + cursor },
    { command: 'node "/other/scripts/cursor-shell-gate.js"' },
    { command: 'node ' + cursor + ' && echo "keep"' },
  ];
  const hooks = [
    { command: 'node ' + cursor },
    { command: 'bash "/cache/node_modules/thumbgate/scripts/hook-auto-capture.sh"' },
    { command: 'bash scripts/thumbgate_session_start.sh' },
    ...unrelated,
  ];
  const { next, removed } = stripThumbGate({ hooks: { Stop: hooks } });
  assert.equal(removed.length, 3);
  assert.deepEqual(next.hooks.Stop, unrelated);
});

test('recognizes only the documented package and executable in a Cursor runner', () => {
  const runner = 'npx --yes --package thumbgate@latest thumbgate cursor-gate';
  const keep = [
    runner.replace('thumbgate@', 'other@'),
    runner.replace(' thumbgate ', ' foreign '),
    runner + ' && echo keep',
    runner.replace('cursor-gate', 'unrelated'),
  ].map((command) => ({ command }));
  const hooks = [{ command: runner, failClosed: true }, ...keep];
  const { next, removed } = stripThumbGate({ hooks: { beforeShellExecution: hooks } });
  assert.deepEqual(removed, ['beforeShellExecution: ' + runner]);
  assert.deepEqual(next.hooks.beforeShellExecution, keep);
});

test('recognizes a legacy Cursor script from a verified source, keeping foreign and ambiguous scripts', () => {
  const w = world();
  try {
    const script = (root) => 'node ' + JSON.stringify(path.join(root, 'scripts', 'cursor-shell-gate.js'));
    const ours = path.join(w.home, 'old source');
    const foreign = path.join(w.home, 'ThumbGate');
    for (const [root, name] of [[ours, 'thumbgate'], [foreign, 'other']]) {
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, bin: { thumbgate: 'bin/cli.js' } }));
      fs.writeFileSync(path.join(root, 'scripts', 'cursor-shell-gate.js'), 'throw new Error("do not run")');
    }
    const lone = path.join(w.home, 'unknown');
    const keep = [
      script(foreign), script(lone), script(ours) + ' --extra', script(ours).replace('node ', 'bash '),
      script(ours) + ' && echo keep', script(path.join(w.home, '$source', 'ThumbGate')),
    ].map((command) => ({ command }));
    const hooks = [{ command: script(ours), failClosed: true }, ...keep];
    const result = stripThumbGate({ hooks: { beforeShellExecution: hooks } });
    assert.equal(result.removed.length, 1);
    assert.deepEqual(result.next.hooks.beforeShellExecution, keep);
    assert.deepEqual(result.unconfirmed, [lone]);
    fs.rmSync(foreign, { recursive: true });
    assert.equal(stripThumbGate({ hooks: { beforeShellExecution: [{ command: script(foreign) }] } }).removed.length, 1);
  } finally {
    w.done();
  }
});

test('cloud reply hooks round-trip only with the original mode, interpreter and checkout scope', () => {
  const w = world();
  try {
    const { wireReplyDiscipline } = require('../scripts/cloud-setup');
    const projectDir = path.join(w.home, 'cloud source');
    fs.mkdirSync(path.join(projectDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'bin'));
    fs.writeFileSync(path.join(projectDir, 'bin', 'cli.js'), '');
    fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"thumbgate","bin":{"thumbgate":"bin/cli.js"}}');
    fs.writeFileSync(path.join(projectDir, 'scripts', 'reply-discipline-gates.js'), 'throw new Error("do not run")');
    const install = wireReplyDiscipline({ home: w.home, projectDir });
    const settings = JSON.parse(fs.readFileSync(install.settingsPath, 'utf8'));
    const command = settings.hooks.Stop[0].hooks[0].command;
    const keep = [
      command.replace(' stop ', ' other '),
      command.replace('node ', 'bash '),
      command.replace('--only-under="' + projectDir, '--only-under="' + w.home),
      command + ' && echo keep',
    ].map((text) => ({ command: text }));
    settings.hooks.Stop[0].hooks.push(...keep);
    const { next, removed } = stripThumbGate(settings);
    assert.equal(removed.length, 2);
    assert.deepEqual(next, { hooks: { Stop: [{ hooks: keep }] } });
    assert.deepEqual(stripThumbGate(next).removed, []);
  } finally {
    w.done();
  }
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

test('legacy status line is removed only in its own slot', () => {
  const statusLine = { type: 'command', command: 'bash ~/.thumbgate/statusline.sh' };
  const hooks = { Stop: [statusLine] };
  assert.deepEqual(stripThumbGate({ statusLine, hooks }).next, { hooks });
  const custom = { command: statusLine.command + ' && echo mine' };
  assert.deepEqual(stripThumbGate({ statusLine: custom }).next.statusLine, custom);
});

test('cloud Cursor install with an absolute ThumbGate runner is reversible', () => {
  const w = world();
  try {
    const { wireCursorProjectHooks } = require('../scripts/cloud-setup');
    const runner = '/usr/local/bin/thumbgate';
    wireCursorProjectHooks({ projectDir: w.project, runner });
    const file = path.join(w.project, '.cursor', 'hooks.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const keep = [
      runner + '-other cursor-gate',
      'echo ' + runner + ' cursor-gate',
      runner + ' cursor-gate && echo mine',
      runner + ' other',
      '/other;echo/bin/thumbgate cursor-gate',
    ].map((command) => ({ command }));
    config.hooks.beforeShellExecution.push({ command: '"/Program Files/bin/thumbgate" cursor-gate' }, ...keep);
    const { next, removed } = stripThumbGate(config);
    assert.equal(removed.length, 9);
    assert.deepEqual(next.hooks, { beforeShellExecution: keep });
  } finally {
    w.done();
  }
});
