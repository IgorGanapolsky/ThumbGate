'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
// What 1.104.0 wrote to ~/.gemini/settings.json, with one hook and one setting of the person's own beside it.
const OLD = (sub) => `[ -x "$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate" ] && exec "$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate" "${sub}" || exec npm "exec" "--yes" "--package" "thumbgate@1.104.0" "--" "thumbgate" "${sub}"`;
const oldSettings = () => ({
  theme: 'Dracula',
  hooks: {
    PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: OLD('gate-check') }, { type: 'command', command: 'my-own-hook.sh' }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: OLD('hook-auto-capture') }] }],
  },
});

function sandbox(settings) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-google-heal-'));
  const file = path.join(home, '.gemini', 'settings.json');
  if (settings !== undefined) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof settings === 'string' ? settings : JSON.stringify(settings));
  }
  const run = (args, env = {}) => spawnSync(process.execPath, args, {
    cwd: home, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', DO_NOT_TRACK: '1', THUMBGATE_NO_AUTO_UPDATE: '1', ...env },
  });
  return { home, file, run, read: () => fs.readFileSync(file, 'utf8') };
}

function assertRepaired(box) {
  const s = JSON.parse(box.read());
  assert.match(s.hooks.BeforeTool[0].hooks[0].command, /gate-check/);
  assert.match(s.hooks.BeforeAgent[0].hooks[0].command, /hook-auto-capture/);
  assert.equal(s.theme, 'Dracula');
  assert.deepEqual(s.hooks.PreToolUse, [{ matcher: '.*', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] }]);
  assert.equal(s.hooks.UserPromptSubmit, undefined);
}

for (const command of ['finish-update', 'version']) {
  test(`${command} replaces the Gemini hooks an older init wrote, once, and keeps the person's own`, () => {
    const box = sandbox(oldSettings());
    const first = box.run([CLI, command]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /Updated the Gemini CLI hooks/);
    assert.doesNotMatch(first.stdout, /Gemini/, 'stdout stays clean for scripts and JSON-RPC');
    assertRepaired(box);
    const after = box.read();
    assert.doesNotMatch(box.run([CLI, command]).stderr, /Gemini/);
    assert.equal(box.read(), after);
  });
}

test('it never adds Gemini hooks for someone who had none, and never touches a file it cannot read', () => {
  for (const settings of [undefined, { theme: 'x' }, '{ // comment\n "hooks": {"PreToolUse": []} }',
    { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'other-tool gate-check' }] }] } }]) {
    const box = sandbox(settings);
    const before = settings === undefined ? null : box.read();
    assert.equal(box.run([CLI, 'finish-update']).status, 0);
    if (before === null) assert.equal(fs.existsSync(box.file), false);
    else assert.equal(box.read(), before);
  }
});

test("another tool's gate-check hook survives the repair, under both event names", () => {
  const theirs = { matcher: '.*', hooks: [{ type: 'command', command: '/opt/company/gate-check --audit' }] };
  const settings = oldSettings();
  settings.hooks.PreToolUse.push(theirs);
  settings.hooks.BeforeTool = [theirs];
  const box = sandbox(settings);
  box.run([CLI, 'finish-update']);
  const { hooks } = JSON.parse(box.read());
  assert.deepEqual(hooks.BeforeTool[0], theirs);
  assert.match(hooks.BeforeTool[1].hooks[0].command, /gate-check/);
  assert.deepEqual(hooks.PreToolUse.at(-1), theirs);
});

test("a checkout's own hooks are found in a folder of any name, another tool's bin/cli.js is not", () => {
  const box = sandbox();
  const checkout = (dir, name) => {
    fs.mkdirSync(path.join(box.home, dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(box.home, dir, 'package.json'), JSON.stringify({ name }));
    return { type: 'command', command: `node ${path.join(box.home, dir, 'bin', 'cli.js')} gate-check` };
  };
  const ours = checkout('project', 'thumbgate');
  const theirs = checkout('company', 'company-gate');
  const capture = { type: 'command', command: theirs.command.replace('gate-check', 'hook-auto-capture') };
  fs.mkdirSync(path.dirname(box.file), { recursive: true });
  fs.writeFileSync(box.file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [ours, theirs] }], UserPromptSubmit: [{ hooks: [capture] }], BeforeTool: [{ hooks: [theirs] }] } }));
  assert.match(box.run([CLI, 'finish-update']).stderr, /Updated the Gemini CLI hooks/);
  const { hooks } = JSON.parse(box.read());
  assert.deepEqual(hooks.PreToolUse, [{ hooks: [theirs] }]);
  assert.deepEqual(hooks.BeforeTool[0], { hooks: [theirs] });
  assert.equal(hooks.BeforeTool.length, 2);
  assert.deepEqual(hooks.UserPromptSubmit, [{ hooks: [capture] }]);

  fs.writeFileSync(box.file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [capture] }] } }));
  assert.equal(box.run([CLI, 'finish-update']).stderr, '', 'their hooks alone start no repair');
});

test('settings with comments are left alone, and the person is told', () => {
  const box = sandbox(`// see https://example.com/x\n${JSON.stringify(oldSettings())} /* end */`);
  const before = box.read();
  const r = box.run([CLI, 'finish-update']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not plain JSON, so it was left alone/);
  assert.equal(box.read(), before);
});

test('an update says so when the new version could not bring the hooks up to date', () => {
  const box = sandbox();
  const cli = path.join(box.home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'bin', 'cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  const update = JSON.stringify(path.join(ROOT, 'scripts', 'update-command.js'));
  for (const [code, expected] of [[1, /its hooks were not\. Run {2}thumbgate init/], [0, /^$/]]) {
    fs.writeFileSync(cli, `switch (process.argv[2]) { case 'finish-update': process.exit(${code}); }`);
    assert.match(box.run(['-e', `require(${update}).finishWithInstalledVersion({ method: 'runtime', env: process.env })`]).stderr, expected);
  }
});

test('the opt-out leaves the old hooks alone', () => {
  const box = sandbox(oldSettings());
  const before = box.read();
  box.run([CLI, 'finish-update'], { THUMBGATE_DISABLE_GOOGLE_SELF_HEAL: '1' });
  assert.equal(box.read(), before);
});

test('finish-update brings an older hook runtime to the installed version from the tarball it is given', () => {
  const box = sandbox();
  const pkg = path.join(box.home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'package.json');
  fs.mkdirSync(path.dirname(pkg), { recursive: true });
  fs.writeFileSync(pkg, JSON.stringify({ name: 'thumbgate', version: '1.0.0' }));
  const script = `const au = require(${JSON.stringify(path.join(ROOT, 'scripts', 'runtime-auto-update.js'))});
    au.refreshRuntime = (dir, version, o) => { console.log(JSON.stringify({ dir, version, downgrade: o.allowDowngrade })); return { ok: true }; };
    process.exit(require(${JSON.stringify(path.join(ROOT, 'scripts', 'update-command.js'))}).finishUpdate(['--tarball=/x/tg.tgz']));`;
  const r = box.run(['-e', script]);
  assert.equal(r.status, 0, r.stderr);
  const call = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(call.version, require('../package.json').version);
  assert.equal(call.dir, path.join(box.home, '.thumbgate', 'runtime'));
});

test('a hook runtime too old to block in Gemini CLI is never reported as protection', () => {
  const box = sandbox(oldSettings());
  const runtime = path.join(box.home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate');
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ name: 'thumbgate', version: '1.104.0' }));
  assert.match(box.run([CLI, 'version']).stderr, /Gemini CLI is NOT protected yet/);
  const doctor = () => {
    const { generateAgentReadinessReport } = require('../scripts/agent-readiness');
    return generateAgentReadinessReport({ projectRoot: box.home, homeDir: box.home, plugin: {} }).warnings.join('\n');
  };
  assert.match(doctor(), /Gemini CLI is NOT protected yet/);
  fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ name: 'thumbgate', version: '1.104.1' }));
  assert.doesNotMatch(doctor(), /NOT protected/);
});
