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
  if (plugin) fs.writeFileSync(path.join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'thumbgate@thumbgate-marketplace': [{ scope: 'user' }] } }));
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
