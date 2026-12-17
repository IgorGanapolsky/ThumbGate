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

test('ensurePluginStatusLine wires statusLine for plugin-only installs without overwriting custom status lines', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plugin-sl-'));
  const claude = path.join(home, '.claude');
  fs.mkdirSync(path.join(claude, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'thumbgate@thumbgate-marketplace': [{ scope: 'user' }] } }));
  const settingsFile = path.join(claude, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark' }));

  const fakeCli = path.join(home, 'thumbgate-cli.js');
  fs.writeFileSync(fakeCli, '// stub\n');
  const desiredCmd = `node ${fakeCli} statusline`;

  const first = dd.ensurePluginStatusLine({ home, command: desiredCmd, now: 456 });
  assert.equal(first.changed, true);
  assert.equal(first.added, true);
  assert.match(first.notice, /status line/i);
  const wired = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(wired.theme, 'dark');
  assert.equal(wired.statusLine.command, desiredCmd);
  assert.ok(fs.existsSync(`${settingsFile}.bak-456`));

  // Running again when healthy changes nothing
  const second = dd.ensurePluginStatusLine({ home, command: desiredCmd });
  assert.equal(second.changed, false);

  // Dead ThumbGate script path gets repaired automatically
  fs.writeFileSync(settingsFile, JSON.stringify({ statusLine: { type: 'command', command: 'node /nonexistent/old/thumbgate/bin/cli.js statusline' } }));
  const repaired = dd.ensurePluginStatusLine({ home, command: desiredCmd, now: 789 });
  assert.equal(repaired.changed, true);
  assert.equal(repaired.repaired, true);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).statusLine.command, desiredCmd);

  // Custom non-ThumbGate statusLine is never overwritten
  fs.writeFileSync(settingsFile, JSON.stringify({ statusLine: { type: 'command', command: 'my-custom-bar' } }));
  const kept = dd.ensurePluginStatusLine({ home, command: desiredCmd });
  assert.equal(kept.changed, false);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).statusLine.command, 'my-custom-bar');
});

test('detects and migrates duplicate standalone MCP server in ~/.claude.json alongside plugin:thumbgate:thumbgate', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-dup-'));
  const proj = path.join(home, 'repo');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'thumbgate@thumbgate-marketplace': [{ scope: 'user' }] } }));
  const claudeJson = path.join(home, '.claude.json');
  fs.writeFileSync(claudeJson, JSON.stringify({
    mcpServers: {
      thumbgate: { command: 'npm', args: ['exec', 'thumbgate@latest'] },
      other: { command: 'other-mcp' },
    },
  }));

  const dups = dd.findDuplicateMcpServers({ home, projectDir: proj });
  assert.equal(dups.length, 1);
  assert.match(dups[0].entries[0].command, /npm exec thumbgate@latest/);
  const notice = dd.duplicateNotice({ home, projectDir: proj });
  assert.match(notice, /plugin:thumbgate:thumbgate/);
  assert.match(notice, /claude mcp remove thumbgate/);

  const res = dd.migrate({ home, projectDir: proj, now: 999 });
  assert.equal(res.ok, true);
  assert.equal(res.changes.length, 1);
  const after = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
  assert.equal('thumbgate' in after.mcpServers, false);
  assert.deepEqual(after.mcpServers.other, { command: 'other-mcp' });
  assert.ok(fs.existsSync(`${claudeJson}.bak-999`));
  assert.equal(dd.duplicateNotice({ home, projectDir: proj }), null);
});
