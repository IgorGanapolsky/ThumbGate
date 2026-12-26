'use strict';

// Codex hooks in the file Codex reads: wiring them.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');

function sandbox() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-home-')));
  const home = path.join(dir, 'home');
  const codexHome = path.join(dir, 'work-profile');
  const project = path.join(dir, 'project');
  for (const d of [home, codexHome, project]) fs.mkdirSync(d);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, PATH: '/usr/bin:/bin',
    THUMBGATE_PUBLISH_STATE: 'unpublished', THUMBGATE_NO_NUDGE: '1', THUMBGATE_NO_AUTO_UPDATE: '1',
    TG_SCRIPTS: path.join(ROOT, 'scripts'),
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

test('init from a stable source checkout installs the launcher the Codex hooks call', () => {
  const box = sandbox();
  // A child process, because the launcher path is fixed from HOME when the module loads.
  const script = `
    const runtime = require(process.env.TG_SCRIPTS + '/hook-runtime.js');
    runtime.isDisposableCheckout = () => false;
    require(process.env.TG_SCRIPTS + '/mcp-config.js').isSourceCheckout = () => true;
    const { wireCodexHooks } = require(process.env.TG_SCRIPTS + '/auto-wire-hooks.js');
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
  // Registered, so the repair gets as far as wiring.
  fs.writeFileSync(path.join(box.codexHome, 'config.toml'), '[mcp_servers.thumbgate]\ncommand = "thumbgate"\n');
  const script = `
    let downloads = 0;
    require(process.env.TG_SCRIPTS + '/install-shim.js').prepareRuntime = () => ({ ok: true, ran: Boolean(++downloads) });
    const runtime = require(process.env.TG_SCRIPTS + '/hook-runtime.js');
    runtime.isDisposableCheckout = () => true;
    const { repairCodexHooks } = require(process.env.TG_SCRIPTS + '/codex-self-heal.js');
    const { wireCodexHooks } = require(process.env.TG_SCRIPTS + '/auto-wire-hooks.js');
    const repaired = !repairCodexHooks().skipped;
    const afterRepair = downloads;
    wireCodexHooks({});
    console.log(JSON.stringify([repaired, afterRepair, downloads]));
  `;
  try {
    const result = cp.spawnSync(process.execPath, ['-e', script], { cwd: box.project, env: box.env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').pop()), [true, 0, 1]);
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
    const runtime = require(process.env.TG_SCRIPTS + '/hook-runtime.js');
    runtime.isDisposableCheckout = () => false;
    require(process.env.TG_SCRIPTS + '/mcp-config.js').isSourceCheckout = () => true;
    require(process.env.TG_SCRIPTS + '/install-shim.js').prepareRuntime = () => ({ ok: true });
    require(process.env.TG_SCRIPTS + '/auto-wire-hooks.js').wireCodexHooks({});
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

test('a refused hooks.json leaves config.toml alone', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  fs.writeFileSync(toml, 'model = "x"\n');
  fs.writeFileSync(path.join(box.codexHome, 'hooks.json'), '{ not json');
  const script = `
    require(process.env.TG_SCRIPTS + '/install-shim.js').prepareRuntime = () => ({ ok: true });
    const { wireCodexHooks } = require(process.env.TG_SCRIPTS + '/auto-wire-hooks.js');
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

// Child scripts are fixed text: the folder they load from arrives in the environment.
const runtimePath = "process.env.TG_SCRIPTS + '/hook-runtime.js'";
const wirePath = "process.env.TG_SCRIPTS + '/auto-wire-hooks.js'";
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
    fs.writeFileSync(hooksPath, before);
    const result = inChild(box, `${failWrites}console.log(require(${wirePath}).wireCodexHooks({}).error);`, env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /disk full/);
    assert.equal(fs.readFileSync(hooksPath, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(codex).filter((name) => name.endsWith('.tmp')), []);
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

test('a shell line that also runs another tool is not ThumbGate\'s to replace', () => {
  const { isThumbgateCodexCommand } = require('../scripts/auto-wire-hooks');
  for (const theirs of [
    "sh -lc 'my-audit && thumbgate gate-check'",
    'bash -c "thumbgate gate-check; my-audit"',
    "sh -c 'sh -c \"my-audit && thumbgate gate-check\"'",
    "sh -c 'thumbgate gate-check \"$(my-audit)\"'",
    'thumbgate gate-check `my-audit`',
    'bash /opt/not-thumbgate_session_start.sh.d/audit.sh',
  ]) assert.equal(isThumbgateCodexCommand(theirs), false, theirs);
  for (const ours of [
    "bash -c 'thumbgate gate-check'",
    "sh -lc 'exec thumbgate serve'",
    "sh -lc 'mkdir -p x && thumbgate gate-check || true'",
  ]) assert.equal(isThumbgateCodexCommand(ours), true, ours);
});

test('wiring keeps another tool\'s TOML hook table, and an indented table after a ThumbGate one', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  // Both tables: one names our subcommand, the other passes a ThumbGate line to its own `-c`.
  const theirs = '[hooks.pre_tool_use]\ncommand = "other-tool"\nargs = ["gate-check"]\n'
    + '[hooks.post_tool_use]\ncommand = "other-tool"\nargs = ["-c", "thumbgate gate-check"]\n';
  const stale = '[hooks.user_prompt_submit]\ncommand = "thumbgate"\nargs = ["hook-auto-capture"]\n';
  fs.writeFileSync(toml, `${theirs}${stale}  [mcp_servers.other]\n  command = "keep-me"\n`);
  try {
    assert.equal(box.init().status, 0);
    const text = fs.readFileSync(toml, 'utf8');
    assert.ok(text.includes(theirs), text);
    assert.match(text, /\[mcp_servers\.other\]\n\s*command = "keep-me"/);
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
  const heal = `require(process.env.TG_SCRIPTS + '/codex-self-heal.js').repairCodexHooks({});`;
  const read = () => (fs.existsSync(hooksPath) ? fs.readFileSync(hooksPath, 'utf8') : '');
  try {
    assert.equal(inChild(box, heal).status, 0);
    assert.equal(read(), '', 'never set up');
    assert.equal(inChild(box, `require(${wirePath}).wireCodexHooks({});`).status, 0);
    assert.match(read(), /gate-check/);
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
