'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dd = require('../scripts/plugin-dedupe');

function fixture({ plugin = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dedupe-'));
  const claude = path.join(home, '.claude');
  fs.mkdirSync(path.join(claude, 'plugins'), { recursive: true });
  if (plugin) fs.writeFileSync(path.join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'thumbgate@thumbgate-marketplace': [{ scope: 'user', installPath: path.resolve(__dirname, '..') }] } }));
  const settings = {
    theme: 'dark',
    statusLine: { type: 'command', command: 'bash ~/.thumbgate/statusline.sh' },
    hooks: {
      PreToolUse: [
        { matcher: '.*', hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] },
      ],
    },
  };
  fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify(settings));
  return { home, file: path.join(claude, 'settings.json'), projectDir: path.join(home, 'proj') };
}

test('with the plugin and older hooks both present, the notice names the fix', () => {
  const f = fixture();
  assert.match(dd.duplicateNotice({ home: f.home, projectDir: f.projectDir }), /migrate-to-plugin/);
});

test('without the plugin there is no notice and migrate refuses', () => {
  const f = fixture({ plugin: false });
  assert.equal(dd.duplicateNotice({ home: f.home, projectDir: f.projectDir }), null);
  const res = dd.migrate({ home: f.home, projectDir: f.projectDir });
  assert.equal(res.ok, false);
  assert.match(fs.readFileSync(f.file, 'utf8'), /gate-check/);
});

test('migrate removes only ThumbGate hooks, keeps other hooks and the status line, and writes a backup', () => {
  const f = fixture();
  const dry = dd.migrate({ home: f.home, projectDir: f.projectDir, dryRun: true });
  assert.equal(dry.changes.length, 1);
  assert.match(fs.readFileSync(f.file, 'utf8'), /gate-check/, 'a dry run changes nothing');

  const res = dd.migrate({ home: f.home, projectDir: f.projectDir, now: 123 });
  assert.equal(res.ok, true);
  const after = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(after.theme, 'dark');
  assert.ok(after.statusLine, 'status line kept');
  assert.equal(after.hooks.PreToolUse.length, 1);
  assert.equal(after.hooks.PreToolUse[0].hooks[0].command, 'echo mine');
  assert.ok(fs.existsSync(`${f.file}.bak-123`));
  assert.equal(dd.duplicateNotice({ home: f.home, projectDir: f.projectDir }), null, 'nothing left to report');
});

test('migration removes only the matching plugin event and preserves Ralph and reply hooks', () => {
  const f = fixture();
  try {
    const src = path.join(f.home, 'neutral source');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'thumbgate', bin: { thumbgate: 'bin/cli.js' } }));
    const cli = 'node ' + JSON.stringify(path.join(src, 'bin', 'cli.js'));
    const reply = 'node "' + src + '/scripts/reply-discipline-gates.js" stop --only-under="' + src + '"';
    const keep = [
      cli + ' verify-stop', 'npx thumbgate verify-stop',
      cli + ' gate-check', reply, 'echo mine',
    ].map((command) => ({ command }));
    const settings = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    settings.hooks.Stop = [{ hooks: [...keep, { command: cli + ' claim-stop-check' }] }];
    settings.hooks.PostToolUse = [{ matcher: 'Edit', hooks: [{ command: cli + ' observe-tool-result' }] }];
    settings.hooks.UserPromptSubmit = [{ command: 'bash "' + src + '/scripts/hook-auto-capture.sh"' }];
    fs.writeFileSync(f.file, JSON.stringify(settings));
    assert.equal(dd.migrate(f).changes[0].removed.length, 3);
    const after = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    assert.deepEqual(after.hooks.Stop[0].hooks, keep);
    assert.deepEqual(after.hooks.PostToolUse, settings.hooks.PostToolUse);
    assert.equal(after.hooks.UserPromptSubmit, undefined);
    assert.deepEqual(after.statusLine, settings.statusLine);
    assert.deepEqual(dd.findDuplicates(f), []);
  } finally {
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});

test('an older plugin declaring the same Stop command cannot replace stronger checks', () => {
  const f = fixture();
  try {
    const dir = path.join(f.home, '.claude', 'plugins');
    const root = path.join(dir, 'old');
    fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'cli.js'), 'throw new Error("never execute plugin code")');
    const info = { plugins: { 'thumbgate@example': [{ scope: 'user', installPath: root }] } };
    fs.writeFileSync(path.join(dir, 'installed_plugins.json'), JSON.stringify(info));
    const hooks = require('../hooks/hooks.json').hooks;
    fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { Stop: hooks.Stop, PreToolUse: [{ hooks: [hooks.PreToolUse[0].hooks[0]] }] },
    }));
    const settings = JSON.parse(fs.readFileSync(f.file));
    const cli = 'node ' + JSON.stringify(path.resolve(__dirname, '..', 'bin', 'cli.js'));
    settings.hooks.PreToolUse[0].hooks[0].command = cli + ' gate-check';
    settings.hooks.Stop = [{ hooks: [{ command: cli + ' claim-stop-check' }] }];
    fs.writeFileSync(f.file, JSON.stringify(settings));
    assert.deepEqual(dd.migrate(f).changes, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), settings);
    assert.equal(dd.duplicateNotice(f), null);

    // A copied CLI alone is insufficient. Both matching gate files must be present.
    const copy = file => fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, file));
    fs.mkdirSync(path.join(root, 'scripts'));
    copy('bin/cli.js');
    copy('scripts/hook-stop-anti-claim.js');
    assert.deepEqual(dd.migrate(f).changes, []);
    copy('scripts/claim-gate-stop.js');
    assert.equal(dd.migrate(f).changes[0].removed.length, 1);
    const next = JSON.parse(fs.readFileSync(f.file));
    assert.deepEqual(next.hooks.PreToolUse, settings.hooks.PreToolUse);
    assert.equal(next.hooks.Stop, undefined);
  } finally {
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});

test('missing, disabled or project-only plugin cannot replace a user hook', () => {
  const f = fixture();
  try {
    const key = 'thumbgate@thumbgate-marketplace';
    const db = path.join(f.home, '.claude', 'plugins', 'installed_plugins.json');
    const settings = JSON.parse(fs.readFileSync(f.file));
    const installPath = path.resolve(__dirname, '..');
    for (const [record, enabled] of [
      [{ scope: 'user' }, true],
      [{ scope: 'user', installPath: f.home }, true],
      [{ scope: 'project', installPath }, true],
      [{ scope: 'user', installPath }, false],
    ]) {
      fs.writeFileSync(db, JSON.stringify({ plugins: { [key]: [record] } }));
      settings.enabledPlugins = { [key]: enabled };
      fs.writeFileSync(f.file, JSON.stringify(settings));
      assert.equal(dd.duplicateNotice(f), null);
      assert.equal(dd.migrate(f).ok, false);
      assert.deepEqual(dd.migrate({ ...f, force: true }).changes, []);
      assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), settings);
    }
  } finally {
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});

test('migration recognizes the original npm-only fallback for a matching event', () => {
  const f = fixture();
  try {
    const prefix = JSON.stringify(path.join(f.home, '.thumbgate', 'runtime'));
    const command = 'mkdir -p ' + prefix + ' && exec npm "exec" "--prefix" ' + prefix + ' "--yes" "--package" "thumbgate@1.0.0" "--" "thumbgate" "gate-check"';
    const keep = [command.replace('thumbgate@', 'another@'), command + ' && echo keep', 'echo ' + command].map((command) => ({ command }));
    const bare = command.replace('"gate-check"', 'gate-check');
    const npx = 'npx "--yes" "--package" "thumbgate@1.2.3" "thumbgate" gate-check';
    keep.push({ command: npx.replace('thumbgate@', 'other@') }, { command: npx + ' && echo keep' },
      { command: npx.replace('gate-check', 'other') }, { command: bare + ' && echo keep' });
    const generated = [command, bare, npx].map(command => ({ command }));
    fs.writeFileSync(f.file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [...generated, ...keep] }] } }));
    assert.equal(dd.migrate(f).changes[0].removed.length, 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file)).hooks.PreToolUse[0].hooks, keep);
  } finally {
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});
