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
  fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark', model: 'opus' }));

  const fakeDir = path.join(home, 'thumbgate', 'bin');
  fs.mkdirSync(fakeDir, { recursive: true });
  const fakeCli = path.join(fakeDir, 'cli.js');
  fs.writeFileSync(fakeCli, '// stub\n');
  const desiredCmd = `node ${fakeCli} statusline-render`;

  // Also verify CLAUDE_PLUGIN_ROOT resolves to `statusline-render` (the real CLI subcommand)
  const resolvedFromEnv = dd.ensurePluginStatusLine({
    home,
    env: { CLAUDE_PLUGIN_ROOT: path.join(home, 'thumbgate') },
    dryRun: true,
  });
  assert.equal(resolvedFromEnv.changed, true);
  assert.match(resolvedFromEnv.command, /bin[\\/]cli\.js statusline-render$/);

  assert.equal(dd.inspectStatusLine({ home }).status, 'missing');

  const first = dd.ensurePluginStatusLine({ home, command: desiredCmd, now: 456 });
  assert.equal(first.changed, true);
  assert.equal(first.added, true);
  assert.match(first.notice, /status line/i);
  const wired = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(wired.theme, 'dark');
  assert.equal(wired.model, 'opus');
  assert.equal(wired.statusLine.command, desiredCmd);
  assert.ok(fs.existsSync(`${settingsFile}.bak-456`));
  assert.deepEqual(dd.inspectStatusLine({ home }).status, 'thumbgate');

  // Running again when healthy changes nothing
  const second = dd.ensurePluginStatusLine({ home, command: desiredCmd });
  assert.equal(second.changed, false);

  // Dead ThumbGate-owned script path gets repaired automatically (and notice uses redacted path)
  fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark', statusLine: { type: 'command', command: 'node /nonexistent/old/thumbgate/bin/cli.js statusline-render' } }));
  assert.equal(dd.inspectStatusLine({ home }).status, 'broken-thumbgate');
  const repaired = dd.ensurePluginStatusLine({ home, command: desiredCmd, now: 789 });
  assert.equal(repaired.changed, true);
  assert.equal(repaired.repaired, true);
  assert.match(repaired.notice, /~\/\.claude\/settings\.json/);
  assert.equal(repaired.notice.includes(home), false, 'notice must redact home path');
  const repairedData = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(repairedData.theme, 'dark');
  assert.equal(repairedData.statusLine.command, desiredCmd);

  // Custom non-ThumbGate statusLine is never overwritten — even if path/args mention "thumbgate"
  const customWithWord = 'bash /nonexistent/my-thumbgate-notes/custom-bar.sh';
  fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark', statusLine: { type: 'command', command: customWithWord } }));
  assert.equal(dd.isThumbGateStatusLineCommand(customWithWord), false);
  assert.equal(dd.inspectStatusLine({ home }).status, 'custom');
  const kept = dd.ensurePluginStatusLine({ home, command: desiredCmd });
  assert.equal(kept.changed, false);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).statusLine.command, customWithWord);

  // settings.local.json custom statusLine wins over a broken ThumbGate entry in settings.json
  const localFile = path.join(claude, 'settings.local.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ statusLine: { type: 'command', command: 'node /nonexistent/old/thumbgate/bin/cli.js statusline-render' } }));
  fs.writeFileSync(localFile, JSON.stringify({ statusLine: { type: 'command', command: 'my-local-bar' } }));
  assert.equal(dd.inspectStatusLine({ home }).status, 'custom');
  assert.equal(dd.ensurePluginStatusLine({ home, command: desiredCmd }).changed, false);
  assert.match(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).statusLine.command, /nonexistent/, 'shared settings left untouched when local overrides');
});

test('uninstall removes plugin-wired ThumbGate statusLine and preserves user custom statusLine', () => {
  const { uninstall } = require('../scripts/uninstall');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plugin-uninst-'));
  const proj = path.join(home, 'repo');
  const claude = path.join(home, '.claude');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(claude, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'thumbgate@thumbgate-marketplace': [{ scope: 'user' }] } }));
  const settingsFile = path.join(claude, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark' }));

  const fakeDir = path.join(home, 'thumbgate', 'bin');
  fs.mkdirSync(fakeDir, { recursive: true });
  const fakeCli = path.join(fakeDir, 'cli.js');
  fs.writeFileSync(fakeCli, '// stub\n');
  const desiredCmd = `node ${fakeCli} statusline-render`;

  dd.ensurePluginStatusLine({ home, command: desiredCmd });
  assert.equal(dd.inspectStatusLine({ home }).status, 'thumbgate');
  uninstall({ home, projectDir: proj });
  const afterRemove = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(afterRemove.theme, 'dark');
  assert.equal(afterRemove.statusLine, undefined);

  // User-owned custom statusLine survives uninstall untouched
  fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark', statusLine: { type: 'command', command: 'my-own-bar' } }));
  uninstall({ home, projectDir: proj });
  const afterCustom = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(afterCustom.statusLine.command, 'my-own-bar');
});

test('detects and migrates duplicate standalone MCP server with redacted metadata and accurate wording', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-dup-'));
  const proj = path.join(home, 'repo');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'thumbgate@thumbgate-marketplace': [{ scope: 'user' }] } }));
  const claudeJson = path.join(home, '.claude.json');
  fs.writeFileSync(claudeJson, JSON.stringify({
    mcpServers: {
      thumbgate: { command: '/usr/local/bin/npm', args: ['exec', '--token=secret-value-123', 'thumbgate@latest'] },
      other: { command: 'other-mcp' },
    },
    projects: {
      [proj]: {
        mcpServers: {
          thumbgate: { url: 'https://internal.example.corp/mcp?api_key=supersecret' },
        },
      },
    },
  }));

  const dups = dd.findDuplicateMcpServers({ home, projectDir: proj });
  assert.equal(dups.length, 1);
  assert.equal(dups[0].displayFile, '~/.claude.json');
  assert.equal(dups[0].entries.length, 2);
  assert.deepEqual(dups[0].entries[0], { scope: 'user', key: 'thumbgate', transport: 'stdio:npm' });
  assert.deepEqual(dups[0].entries[1], { scope: 'project', key: 'thumbgate', transport: 'remote:https' });
  const serialized = JSON.stringify(dups[0].entries) + dups[0].removed.join(' ');
  assert.equal(serialized.includes('secret-value-123'), false, 'raw MCP args must be redacted');
  assert.equal(serialized.includes('supersecret'), false, 'raw MCP endpoint URLs must be redacted');
  assert.equal(serialized.includes('internal.example.corp'), false, 'raw MCP hosts must be redacted');
  assert.equal(serialized.includes(proj), false, 'raw project paths must not leak into scope metadata');

  const notice = dd.duplicateNotice({ home, projectDir: proj });
  assert.match(notice, /plugin:thumbgate:thumbgate/);
  assert.match(notice, /~\/\.claude\.json/);
  assert.match(notice, /can load ThumbGate tools twice/);
  assert.equal(notice.includes('is active'), false, 'configured entry must not be reported as proof both servers ran');
  assert.equal(notice.includes('secret-value-123'), false);
  assert.match(notice, /claude mcp remove thumbgate/);

  const res = dd.migrate({ home, projectDir: proj, now: 999 });
  assert.equal(res.ok, true);
  assert.equal(res.changes.length, 1);
  const after = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
  assert.equal('thumbgate' in after.mcpServers, false);
  assert.equal('thumbgate' in after.projects[proj].mcpServers, false);
  assert.deepEqual(after.mcpServers.other, { command: 'other-mcp' });
  assert.ok(fs.existsSync(`${claudeJson}.bak-999`));
  assert.equal(dd.duplicateNotice({ home, projectDir: proj }), null);
});

test('init for claude-code skips the hooks the plugin already has when the plugin is active, unless asked', () => {
  const { spawnSync } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-plugin-'));
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'thumbgate@ThumbGate': [{ scope: 'user' }] } }));
  const settings = path.join(home, '.claude', 'settings.json');
  const seed = JSON.stringify({ theme: "dark", enabledPlugins: { "thumbgate@ThumbGate": true } }) + "\n";
  fs.writeFileSync(settings, seed);
  const run = (extra = {}) => spawnSync(process.execPath, ['-e', "const w=require(process.env.TG_WIRE);process.stdout.write(JSON.stringify(w.wireHooks({agent:'claude-code',dryRun:true})))"], {
    cwd: home, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_SKILL_SHELL_HOOK: '0', TG_WIRE: path.join(__dirname, '..', 'scripts', 'auto-wire-hooks.js'), ...extra },
  });
  const skipped = JSON.parse(run().stdout.trim().split('\n').pop());
  assert.equal(skipped.skipped, 'plugin-installed');
  assert.deepEqual(skipped.added.map((a) => a.lifecycle), ['PostToolUse']); // dry run: only the scanner the plugin lacks
  assert.equal(fs.readFileSync(settings, "utf8"), seed);
  const forced = JSON.parse(run({ THUMBGATE_INIT_WITH_PLUGIN: '1' }).stdout.trim().split('\n').pop());
  assert.notEqual(forced.skipped, 'plugin-installed');
});

test('with the plugin installed, init adds only the skill-shell check and tool-result scanner the plugin lacks, and says it skipped', () => {
  const { spawnSync } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-plugin-'));
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'thumbgate@ThumbGate': [{ scope: 'user' }] } }));
  const settings = path.join(home, '.claude', 'settings.json');
  const seed = JSON.stringify({ theme: "dark", enabledPlugins: { "thumbgate@ThumbGate": true } }) + "\n";
  fs.writeFileSync(settings, seed);
  const run = (hook) => spawnSync(process.execPath, ['-e', "const w=require(process.env.TG_WIRE);process.stdout.write(JSON.stringify(w.wireHooks({agent:'claude-code',fetchRuntime:false})))"], {
    cwd: home, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_SKILL_SHELL_HOOK: hook, TG_WIRE: path.join(__dirname, '..', 'scripts', 'auto-wire-hooks.js') },
  });
  const off = JSON.parse(run('0').stdout.trim().split('\n').pop());
  assert.match(off.message, /not an error/);
  assert.match(off.message, /THUMBGATE_INIT_WITH_PLUGIN=1/);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(settings, "utf8")).hooks), ['PostToolUse']);
  const on = JSON.parse(run('1').stdout.trim().split('\n').pop());
  assert.equal(on.changed, true);
  const written = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(Object.keys(written.hooks).sort(), ['PostToolUse', 'PreSkillShellCommand']);
  assert.equal(written.theme, 'dark');
  assert.equal(written.mcpServers, undefined);
  const again = JSON.parse(run('1').stdout.trim().split('\n').pop());
  assert.equal(again.changed, false);
});

test('an installed but disabled plugin does not make init skip its own wiring', () => {
  const { spawnSync } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-plugin-'));
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'thumbgate@ThumbGate': [{ scope: 'user' }] } }));
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'thumbgate@ThumbGate': false } }));
  const out = spawnSync(process.execPath, ['-e', "const w=require(process.env.TG_WIRE);process.stdout.write(JSON.stringify(w.wireHooks({agent:'claude-code',dryRun:true})))"], {
    cwd: home, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_SKILL_SHELL_HOOK: '0', TG_WIRE: path.join(__dirname, '..', 'scripts', 'auto-wire-hooks.js') },
  });
  const result = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.notEqual(result.skipped, 'plugin-installed');
  assert.equal(result.changed, true);
});
