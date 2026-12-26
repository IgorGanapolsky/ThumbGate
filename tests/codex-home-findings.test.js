'use strict';

// Codex hooks in the file Codex reads: wiring them, and taking ThumbGate back out of Codex.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const { uninstall } = require('../scripts/uninstall');

function sandbox() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-home-')));
  const home = path.join(dir, 'home');
  const codexHome = path.join(dir, 'work-profile');
  const project = path.join(dir, 'project');
  for (const d of [home, codexHome, project]) fs.mkdirSync(d);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, PATH: '/usr/bin:/bin',
    THUMBGATE_PUBLISH_STATE: 'unpublished', THUMBGATE_NO_NUDGE: '1', THUMBGATE_NO_AUTO_UPDATE: '1',
  };
  const init = () => cp.spawnSync(process.execPath, [CLI, 'init'], { cwd: project, env, encoding: 'utf8', timeout: 90000 });
  return { dir, home, codexHome, project, env, init };
}

const count = (text, header) => text.split('\n').filter((line) => line === header).length;

test('init finds a custom CODEX_HOME and keeps a hook table that is not ThumbGate\'s, once', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  fs.writeFileSync(toml, '[hooks.pre_tool_use]\ncommand = "other-tool"\n');
  try {
    const result = box.init();
    assert.equal(result.status, 0, result.stderr);
    const text = fs.readFileSync(toml, 'utf8');
    assert.equal(count(text, '[hooks.pre_tool_use]'), 1);
    assert.match(text, /command = "other-tool"/);
    assert.equal(count(text, '[mcp_servers.thumbgate]'), 1);
    assert.ok(fs.existsSync(path.join(box.codexHome, 'hooks.json')));
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('init fails, and says why, when Codex hooks.json cannot be read', () => {
  const box = sandbox();
  fs.writeFileSync(path.join(box.codexHome, 'hooks.json'), '{ not json');
  try {
    const result = box.init();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Codex hooks were not wired: .*left alone/);
    assert.doesNotMatch(result.stdout, /run \/hooks and trust/);
    assert.doesNotMatch(result.stdout, /already configured|initialized/i);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('uninstall removes Codex hooks and the MCP server, and keeps the rest', () => {
  const box = sandbox();
  const codex = path.join(box.home, '.codex');
  fs.mkdirSync(codex);
  fs.writeFileSync(path.join(codex, 'config.toml'), [
    'model = "keep-me"', '',
    '[mcp_servers.thumbgate]', 'command = "sh"', 'args = ["-lc", "thumbgate serve"]', '',
    '[mcp_servers.thumbgate.env]', 'A = "1"', '',
    '[mcp_servers.other]', 'command = "other"', '',
    '[hooks.pre_tool_use]', 'command = "sh"', 'args = ["-lc", "thumbgate gate-check"]', '',
  ].join('\n'));
  fs.writeFileSync(path.join(codex, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [
    { type: 'command', command: '/x/.thumbgate/bin/thumbgate-hook gate-check' },
    { type: 'command', command: 'other-tool' },
  ] }] } }));
  try {
    const result = uninstall({ home: box.home, projectDir: box.project });
    assert.ok(result.changes.length >= 2);
    const text = fs.readFileSync(path.join(codex, 'config.toml'), 'utf8');
    assert.doesNotMatch(text, /thumbgate/);
    assert.match(text, /keep-me/);
    assert.match(text, /\[mcp_servers\.other\]/);
    const { hooks } = JSON.parse(fs.readFileSync(path.join(codex, 'hooks.json'), 'utf8'));
    assert.deepEqual(hooks.PreToolUse[0].hooks.map((h) => h.command), ['other-tool']);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('init from a stable source checkout installs the launcher the Codex hooks call', () => {
  const box = sandbox();
  // A child process, because the launcher path is fixed from HOME when the module loads.
  const script = `
    const runtime = require(${JSON.stringify(path.join(ROOT, 'scripts', 'hook-runtime.js'))});
    runtime.isDisposableCheckout = () => false;
    require(${JSON.stringify(path.join(ROOT, 'scripts', 'mcp-config.js'))}).isSourceCheckout = () => true;
    const { wireCodexHooks } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'auto-wire-hooks.js'))});
    console.log(JSON.stringify(wireCodexHooks({})));
  `;
  try {
    const result = cp.spawnSync(process.execPath, ['-e', script], { cwd: box.project, env: box.env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    const { hooks } = JSON.parse(fs.readFileSync(path.join(box.codexHome, 'hooks.json'), 'utf8'));
    const launcher = path.join(box.home, '.thumbgate', 'bin', 'thumbgate-hook');
    assert.match(hooks.PreToolUse[0].hooks[0].command, /thumbgate-hook"? gate-check$/);
    fs.accessSync(launcher, fs.constants.X_OK);
    // A launcher that is already there is left as it is.
    fs.writeFileSync(launcher, '#!/bin/sh\n# mine\n');
    fs.chmodSync(launcher, 0o755);
    cp.spawnSync(process.execPath, ['-e', script], { cwd: box.project, env: box.env, encoding: 'utf8', timeout: 60000 });
    assert.match(fs.readFileSync(launcher, 'utf8'), /# mine/);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('the repair at MCP start does not download the runtime, and init does', () => {
  const box = sandbox();
  fs.mkdirSync(path.join(box.codexHome, 'sessions'));
  const script = `
    let downloads = 0;
    require(${JSON.stringify(path.join(ROOT, 'scripts', 'install-shim.js'))}).prepareRuntime = () => ({ ok: true, ran: Boolean(++downloads) });
    const runtime = require(${JSON.stringify(path.join(ROOT, 'scripts', 'hook-runtime.js'))});
    runtime.isDisposableCheckout = () => true;
    const { repairCodexHooks } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'codex-self-heal.js'))});
    const { wireCodexHooks } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'auto-wire-hooks.js'))});
    repairCodexHooks();
    const afterRepair = downloads;
    wireCodexHooks({});
    console.log(JSON.stringify([afterRepair, downloads]));
  `;
  try {
    const result = cp.spawnSync(process.execPath, ['-e', script], { cwd: box.project, env: box.env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').pop()), [0, 1]);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('init refuses a hooks.json whose hooks field is a list, and leaves it alone', () => {
  const box = sandbox();
  const file = path.join(box.codexHome, 'hooks.json');
  fs.writeFileSync(file, '{"hooks":[]}');
  try {
    const result = box.init();
    assert.equal(result.status, 1, result.stdout);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"hooks":[]}');
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('init keeps another tool\'s gate-check hook and replaces ThumbGate\'s old one', () => {
  const box = sandbox();
  const file = path.join(box.codexHome, 'hooks.json');
  const other = 'policy-engine gate-check --strict';
  const old = 'npx --yes thumbgate@1.104.1 gate-check';
  fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: other }, { type: 'command', command: old }] }] } }));
  try {
    const result = box.init();
    assert.equal(result.status, 0, result.stderr);
    const commands = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command));
    assert.ok(commands.includes(other), commands.join('\n'));
    assert.ok(!commands.includes(old), commands.join('\n'));
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('wiring replaces the uninstall stub and a launcher that lost its execute bit', () => {
  const box = sandbox();
  const launcher = path.join(box.home, '.thumbgate', 'bin', 'thumbgate-hook');
  const script = `
    const runtime = require(${JSON.stringify(path.join(ROOT, 'scripts', 'hook-runtime.js'))});
    runtime.isDisposableCheckout = () => false;
    require(${JSON.stringify(path.join(ROOT, 'scripts', 'mcp-config.js'))}).isSourceCheckout = () => true;
    require(${JSON.stringify(path.join(ROOT, 'scripts', 'install-shim.js'))}).prepareRuntime = () => ({ ok: true });
    require(${JSON.stringify(path.join(ROOT, 'scripts', 'auto-wire-hooks.js'))}).wireCodexHooks({});
  `;
  const wire = () => {
    const result = cp.spawnSync(process.execPath, ['-e', script], { cwd: box.project, env: box.env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.writeFileSync(launcher, '#!/bin/sh\n# thumbgate-uninstalled-noop-stub\nexit 0\n', { mode: 0o755 });
    wire();
    assert.doesNotMatch(fs.readFileSync(launcher, 'utf8'), /noop-stub/);
    fs.chmodSync(launcher, 0o644);
    wire();
    fs.accessSync(launcher, fs.constants.X_OK);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

function runUninstall(box) {
  const script = `
    const { uninstall } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'uninstall.js'))});
    console.log(JSON.stringify(uninstall({ home: ${JSON.stringify(box.home)}, projectDir: ${JSON.stringify(box.project)} })));
  `;
  const result = cp.spawnSync(process.execPath, ['-e', script], { cwd: box.project, env: box.env, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
}

test('uninstall keeps the tables that are not ThumbGate\'s, however their headers are spelled', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  const kept = [
    '[ mcp_servers.other ]\ncommand = "other"\n',
    '[profiles."work laptop"]\nmodel = "x"\n',
    '[mcp_servers."local.other"]\ncommand = "other"\n',
  ];
  fs.writeFileSync(toml, [
    '[mcp_servers.thumbgate]\ncommand = "thumbgate"\n', kept[0], kept[1],
    '[mcp_servers."local.thumbgate"]\ncommand = "thumbgate"\n', kept[2],
  ].join(''));
  try {
    runUninstall(box);
    assert.equal(fs.readFileSync(toml, 'utf8'), kept.join(''));
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('uninstall still removes the hooks when config.toml cannot be read', () => {
  const box = sandbox();
  fs.mkdirSync(path.join(box.codexHome, 'config.toml'));
  const file = path.join(box.codexHome, 'hooks.json');
  fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }] } }));
  try {
    runUninstall(box);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /gate-check/);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('a refused hooks.json leaves config.toml alone', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  fs.writeFileSync(toml, 'model = "x"\n');
  fs.writeFileSync(path.join(box.codexHome, 'hooks.json'), '{ not json');
  const script = `
    require(${JSON.stringify(path.join(ROOT, 'scripts', 'install-shim.js'))}).prepareRuntime = () => ({ ok: true });
    const { wireCodexHooks } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'auto-wire-hooks.js'))});
    console.log(Boolean(wireCodexHooks({}).error));
  `;
  try {
    const result = cp.spawnSync(process.execPath, ['-e', script], { cwd: box.project, env: box.env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').pop(), 'true');
    assert.equal(fs.readFileSync(toml, 'utf8'), 'model = "x"\n');
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

const runtimePath = JSON.stringify(path.join(ROOT, 'scripts', 'hook-runtime.js'));
const wirePath = JSON.stringify(path.join(ROOT, 'scripts', 'auto-wire-hooks.js'));
const uninstallPath = JSON.stringify(path.join(ROOT, 'scripts', 'uninstall.js'));
const inChild = (box, script, env = box.env) => cp.spawnSync(process.execPath, ['-e', script], { cwd: box.project, env, encoding: 'utf8', timeout: 60000 });

test('wiring with the source-runtime override installs no launcher', () => {
  const box = sandbox();
  const script = `
    require(${runtimePath}).isDisposableCheckout = () => false;
    console.log(JSON.stringify(require(${wirePath}).wireCodexHooks({})));
  `;
  try {
    const result = inChild(box, script, { ...box.env, THUMBGATE_CODEX_USE_SOURCE_RUNTIME: '1' });
    assert.equal(result.status, 0, result.stderr);
    const { hooks } = JSON.parse(fs.readFileSync(path.join(box.codexHome, 'hooks.json'), 'utf8'));
    assert.match(hooks.PreToolUse[0].hooks[0].command, /^node .*cli\.js.* gate-check$/);
    assert.equal(fs.existsSync(path.join(box.home, '.thumbgate', 'bin', 'thumbgate-hook')), false);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('uninstall keeps another tool\'s Codex hook that only mentions ThumbGate', () => {
  const box = sandbox();
  const codex = path.join(box.home, '.codex');
  fs.mkdirSync(codex);
  const foreign = ['/opt/audit/check.sh --skip /work/thumbgate', 'other-tool --label "thumbgate notes"'];
  const ours = ['"/x/.thumbgate/bin/thumbgate-hook" gate-check', 'npx thumbgate@latest gate-check', 'bash /old/scripts/thumbgate_session_start.sh'];
  fs.writeFileSync(path.join(codex, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [
    { hooks: [...ours, foreign[0]].map((command) => ({ type: 'command', command })) },
    { hooks: [{ type: 'command', command: foreign[1] }] },
  ] } }));
  try {
    uninstall({ home: box.home, projectDir: box.project });
    const { hooks } = JSON.parse(fs.readFileSync(path.join(codex, 'hooks.json'), 'utf8'));
    assert.deepEqual(hooks.PreToolUse.flatMap((group) => group.hooks.map((h) => h.command)), foreign);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('a write that fails half way leaves Codex hooks.json as it was', () => {
  const box = sandbox();
  const codex = path.join(box.home, '.codex');
  const hooksPath = path.join(codex, 'hooks.json');
  fs.mkdirSync(codex);
  const before = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [
    { type: 'command', command: 'other-tool' },
    { type: 'command', command: '/x/.thumbgate/bin/thumbgate-hook gate-check' },
  ] }] } });
  // Every write to hooks.json, or to a file beside it named after it, stops after ten characters.
  const failWrites = `
    const fs = require('node:fs');
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, data, options) => {
      if (!String(file).includes('hooks.json')) return write(file, data, options);
      write(file, String(data).slice(0, 10), options);
      throw new Error('disk full');
    };
  `;
  const env = { ...box.env, CODEX_HOME: codex };
  try {
    for (const run of [
      `console.log(JSON.stringify(require(${uninstallPath}).uninstall({ projectDir: ${JSON.stringify(box.project)} })));`,
      `console.log(require(${wirePath}).wireCodexHooks({}).error);`,
    ]) {
      fs.writeFileSync(hooksPath, before);
      const result = inChild(box, failWrites + run, env);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /disk full/);
      assert.equal(fs.readFileSync(hooksPath, 'utf8'), before);
      assert.deepEqual(fs.readdirSync(codex).filter((name) => name.endsWith('.tmp')), []);
    }
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

// Codex reports every file edit as apply_patch, with the patch in tool_input.command.
test('wiring keeps a setting in front of ThumbGate\'s hook, and a command that also runs another tool', () => {
  const box = sandbox();
  const hooksPath = path.join(box.codexHome, 'hooks.json');
  const script = `require(${wirePath}).wireCodexHooks({});`;
  const commands = () => JSON.parse(fs.readFileSync(hooksPath, 'utf8')).hooks.PreToolUse.flatMap((group) => group.hooks.map((h) => h.command));
  try {
    assert.equal(inChild(box, script).status, 0);
    const [plain] = commands();
    const strict = `THUMBGATE_STRICT_ENFORCEMENT=1 ${plain}`;
    const compound = 'my-audit && thumbgate gate-check';
    for (const [first, expected] of [[strict, [strict]], [compound, [compound, plain]]]) {
      fs.writeFileSync(hooksPath, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: first }] }] } }));
      const result = inChild(box, script);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(commands(), expected);
    }
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('wiring leaves alone an event that is not a list, and a config.json it cannot read', () => {
  const box = sandbox();
  const hooksPath = path.join(box.codexHome, 'hooks.json');
  const configPath = path.join(box.codexHome, 'config.json');
  const script = `console.log(JSON.stringify(require(${wirePath}).wireCodexHooks({})));`;
  try {
    const handWritten = JSON.stringify({ hooks: { PreToolUse: { hooks: [{ type: 'command', command: 'other-tool' }] } } });
    fs.writeFileSync(hooksPath, handWritten);
    let result = JSON.parse(inChild(box, script).stdout.trim().split('\n').pop());
    assert.match(result.error, /PreToolUse/);
    assert.equal(fs.readFileSync(hooksPath, 'utf8'), handWritten);

    fs.rmSync(hooksPath);
    fs.writeFileSync(configPath, '{ "model": "keep-me", }');
    result = JSON.parse(inChild(box, script).stdout.trim().split('\n').pop());
    assert.equal(result.error, undefined);
    assert.equal(fs.readFileSync(configPath, 'utf8'), '{ "model": "keep-me", }');
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

// Second adversarial design review (PR 6868).
test('the repair at MCP start does not wire a Codex home where ThumbGate is not registered', () => {
  const box = sandbox();
  box.env.CODEX_HOME = path.join(box.home, '.codex');
  fs.mkdirSync(box.env.CODEX_HOME);
  const hooksPath = path.join(box.env.CODEX_HOME, 'hooks.json');
  const heal = `require(${JSON.stringify(path.join(ROOT, 'scripts', 'codex-self-heal.js'))}).repairCodexHooks({});`;
  const read = () => (fs.existsSync(hooksPath) ? fs.readFileSync(hooksPath, 'utf8') : '');
  try {
    assert.equal(inChild(box, heal).status, 0);
    assert.equal(read(), '', 'never set up');
    assert.equal(inChild(box, `require(${wirePath}).wireCodexHooks({});`).status, 0);
    assert.match(read(), /gate-check/);
    uninstall({ home: box.home, projectDir: box.project });
    const removed = read();
    assert.equal(inChild(box, heal).status, 0);
    assert.equal(read(), removed, 'removal stays removed');
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('removal keeps a config.toml hook table that only mentions ThumbGate', () => {
  const box = sandbox();
  const toml = path.join(box.home, '.codex', 'config.toml');
  const theirs = '[hooks.post_tool_use]\ncommand = "other-tool"\nargs = ["--note", "not thumbgate"]\n';
  fs.mkdirSync(path.dirname(toml));
  fs.writeFileSync(toml, theirs);
  try {
    uninstall({ home: box.home, projectDir: box.project });
    assert.equal(fs.readFileSync(toml, 'utf8'), theirs);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('cleaning the old config.json entries keeps a command that also runs another tool', () => {
  const box = sandbox();
  const configPath = path.join(box.codexHome, 'config.json');
  const compound = 'my-audit && thumbgate gate-check';
  fs.writeFileSync(configPath, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: compound }] }] } }));
  try {
    assert.equal(inChild(box, `require(${wirePath}).wireCodexHooks({});`).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).hooks.PreToolUse[0].hooks[0].command, compound);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('removal judges a config.toml table by what it runs, not by a comment or a note', () => {
  const box = sandbox();
  const toml = path.join(box.home, '.codex', 'config.toml');
  const theirs = '[mcp_servers.github]\ncommand = "gh-mcp"\nargs = ["serve"] # not thumbgate\n\n';
  const hook = '[hooks.post_tool_use]\ncommand = "other-tool" # replaces thumbgate\n\n';
  const adapter = fs.readFileSync(path.join(ROOT, 'adapters', 'codex', 'config.toml'), 'utf8');
  fs.mkdirSync(path.dirname(toml));
  fs.writeFileSync(toml, `${hook}${theirs}${adapter}`);
  try {
    uninstall({ home: box.home, projectDir: box.project });
    const text = fs.readFileSync(toml, 'utf8');
    assert.match(text, /\[mcp_servers\.github\]/);
    assert.match(text, /\[hooks\.post_tool_use\]/);
    assert.doesNotMatch(text, /\[mcp_servers\.thumbgate\]|\[hooks\.pre_tool_use\]/);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('removal keeps another tool\'s config.json hook that only mentions ThumbGate', () => {
  const box = sandbox();
  const configPath = path.join(box.home, '.codex', 'config.json');
  const compound = 'my-audit && thumbgate gate-check';
  fs.mkdirSync(path.dirname(configPath));
  fs.writeFileSync(configPath, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: compound }] }] } }));
  try {
    uninstall({ home: box.home, projectDir: box.project });
    assert.match(fs.readFileSync(configPath, 'utf8'), /my-audit/);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('init keeps an indented table that follows a stale ThumbGate one', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  fs.writeFileSync(toml, '[mcp_servers.thumbgate]\ncommand = "old"\n  [mcp_servers.other]\n  command = "keep-me"\n');
  try {
    const result = box.init();
    assert.equal(result.status, 0, result.stderr);
    assert.match(fs.readFileSync(toml, 'utf8'), /\[mcp_servers\.other\]\n\s*command = "keep-me"/);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('a server given the word thumbgate as a value is not a ThumbGate launcher', () => {
  const { launchesThumbGate } = require('../scripts/uninstall');
  assert.equal(launchesThumbGate({ command: 'repo-mcp', args: ['--repo', 'thumbgate'] }), false);
  assert.equal(launchesThumbGate({ command: 'npx', args: ['-y', 'repo-mcp', '--repo', 'thumbgate'] }), false);
  for (const server of [
    { command: 'thumbgate', args: ['serve'] },
    { command: 'npx', args: ['-y', 'thumbgate@latest', 'serve'] },
    { command: 'npm', args: ['exec', '--', 'thumbgate', 'serve'] },
    { command: 'sh', args: ['-lc', 'exec thumbgate serve'] },
  ]) assert.equal(launchesThumbGate(server), true, JSON.stringify(server));
});

test('init --agent codex says to trust the hooks, once, whether or not Codex was detected', () => {
  for (const detected of [false, true]) {
    const box = sandbox();
    try {
      if (!detected) fs.rmSync(box.codexHome, { recursive: true });
      const result = cp.spawnSync(process.execPath, [CLI, 'init', '--agent', 'codex'], { cwd: box.project, env: box.env, encoding: 'utf8', timeout: 90000 });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.split('run /hooks and trust').length - 1, 1, result.stdout);
      assert.ok(fs.existsSync(path.join(box.codexHome, 'hooks.json')));
    } finally {
      fs.rmSync(box.dir, { recursive: true, force: true });
    }
  }
});
