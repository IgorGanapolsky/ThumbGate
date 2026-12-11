'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  coexistenceReport,
  formatCoexistence,
  preToolUseCommands,
  isThumbgateCommand,
} = require('../scripts/hook-coexistence-doctor');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-coexist-'));
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj));
}

test('preToolUseCommands flattens matcher groups and ignores non-command hooks', () => {
  const settings = {
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] },
        { matcher: 'Write', hooks: [{ type: 'prompt', prompt: 'x' }, { type: 'command', command: 'node other.js' }] },
      ],
      PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'ignored' }] }],
    },
  };
  assert.deepEqual(preToolUseCommands(settings), ['npx thumbgate gate-check', 'node other.js']);
  assert.deepEqual(preToolUseCommands({}), []);
  assert.deepEqual(preToolUseCommands({ hooks: { PreToolUse: 'oops' } }), []);
  assert.deepEqual(preToolUseCommands({ __parseError: true }), []);
});

test('isThumbgateCommand classifies by name, case-insensitive', () => {
  assert.equal(isThumbgateCommand('npx thumbgate gate-check'), true);
  assert.equal(isThumbgateCommand('node /opt/ThumbGate/scripts/hook-pre-tool-use.js'), true);
  assert.equal(isThumbgateCommand('node other.js'), false);
});

test('isThumbgateCommand uses the entry point, not the product name in a path or argument', () => {
  // This repository registers its own hook by a relative script path.
  assert.equal(isThumbgateCommand('node scripts/hook-pre-tool-use.js'), true);
  assert.equal(isThumbgateCommand('npx --yes --package thumbgate@latest thumbgate gate-check'), true);
  assert.equal(isThumbgateCommand('thumbgate gate-check'), true);
  // A foreign hook that lives under a directory named ThumbGate is still foreign.
  assert.equal(isThumbgateCommand('node /workspace/ThumbGate/other-hook.js'), false);
  assert.equal(isThumbgateCommand('pkill -f thumbgate'), false);
});

test('a repo that registers its own relative hook reports ThumbGate as wired and warns about nothing', () => {
  const root = mkTmp();
  writeJson(path.join(root, '.claude', 'settings.json'), {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node scripts/hook-pre-tool-use.js' }] }] },
  });
  const report = coexistenceReport(root, { HOME: path.join(root, 'nohome') });
  assert.equal(report.thumbgateWired, true);
  assert.equal(report.foreignPreToolUseHooks.length, 0);
});

test('no settings files: not wired, no foreign warnings, honest notes stay', () => {
  const home = mkTmp();
  const project = mkTmp();
  const report = coexistenceReport(project, { HOME: home });
  assert.equal(report.thumbgateWired, false);
  assert.equal(report.foreignPreToolUseHooks.length, 0);
  // not-wired is reported as a field, not a warning: agent-readiness already fails doctor on it
  assert.equal(report.warnings.length, 0);
  assert.equal(report.notes.length, 3);
  assert.match(report.notes[0], /--safe-mode/);
  assert.match(report.notes[0], /cli-reference/);
  assert.match(report.notes[0], /inconclusive/);
  assert.match(report.notes[1], /exit code 1/);
  assert.match(report.notes[2], /not inspected/);
  assert.match(formatCoexistence(report), /wired: NO/);
});

test('thumbgate hook in user settings: wired, no warnings', () => {
  const home = mkTmp();
  const project = mkTmp();
  writeJson(path.join(home, '.claude', 'settings.json'), {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] }] },
  });
  const report = coexistenceReport(project, { HOME: home });
  assert.equal(report.thumbgateWired, true);
  assert.equal(report.warnings.length, 0);
  const text = formatCoexistence(report);
  assert.match(text, /wired: yes/);
  assert.match(text, /Other PreToolUse hooks: none found/);
});

test('foreign PreToolUse hook is named with its file and the last-finisher-wins fact', () => {
  const home = mkTmp();
  const project = mkTmp();
  writeJson(path.join(home, '.claude', 'settings.json'), {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] }] },
  });
  writeJson(path.join(project, '.claude', 'settings.json'), {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node /x/rewrite-hook.js' }] }] },
  });
  const report = coexistenceReport(project, { HOME: home });
  assert.equal(report.thumbgateWired, true);
  assert.equal(report.foreignPreToolUseHooks.length, 1);
  assert.equal(report.foreignPreToolUseHooks[0].command, 'node /x/rewrite-hook.js');
  assert.match(report.foreignPreToolUseHooks[0].file, /\.claude\/settings\.json$/);
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0], /finishes last wins/);
  assert.match(report.warnings[0], /rewrite-hook\.js/);
  assert.match(report.warnings[0], /settings\.json/);
  assert.doesNotMatch(report.warnings[0], /undefined/);
  assert.match(report.warnings[0], /later deny still blocks/);
  assert.match(report.warnings[0], /cannot prevent a rewrite/);
  assert.match(report.warnings[0], /executor itself verifies/);
});

test('malformed settings JSON is reported, never throws', () => {
  const home = mkTmp();
  const project = mkTmp();
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{not json');
  const report = coexistenceReport(project, { HOME: home });
  const bad = report.files.find((f) => f.parseError);
  assert.ok(bad, 'parse error recorded');
  assert.match(formatCoexistence(report), /Could not parse/);
});

test('project local settings are inspected too', () => {
  const home = mkTmp();
  const project = mkTmp();
  writeJson(path.join(project, '.claude', 'settings.local.json'), {
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] }] },
  });
  const report = coexistenceReport(project, { HOME: home });
  assert.equal(report.thumbgateWired, true);
});

test('format output states the safe-mode/bare and exit-1 host facts', () => {
  const home = mkTmp();
  const project = mkTmp();
  const text = formatCoexistence(coexistenceReport(project, { HOME: home }));
  assert.match(text, /claude --safe-mode starts without user\/project hooks/);
  assert.match(text, /managed policy hooks still load/);
  assert.match(text, /JSON decisions, not exit code 1/);
  assert.match(text, /managed-settings, plugin and --settings hooks are not inspected/);
});
test('isThumbgateCommand recognizes the commands the ThumbGate installer generates', () => {
  assert.equal(isThumbgateCommand("node '/opt/ThumbGate/bin/cli.js' gate-check"), true);
  assert.equal(isThumbgateCommand("'/home/u/.thumbgate/bin/thumbgate-hook' gate-check"), true);
  assert.equal(isThumbgateCommand("[ -x '$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate' ] && exec '$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate' 'gate-check' || mkdir -p x && exec npm exec thumbgate"), true);
  assert.equal(isThumbgateCommand('node /workspace/ThumbGate/vendor/other/bin/cli.js lint'), false);
  assert.equal(isThumbgateCommand('/usr/local/bin/other-hook gate-check'), false);
});

test('an enabled ThumbGate Claude Code plugin counts as the PreToolUse hook being wired', () => {
  const home = mkTmp();
  const project = mkTmp();
  writeJson(path.join(home, '.claude', 'settings.json'), {
    enabledPlugins: { 'thumbgate@thumbgate-marketplace': true, 'other@somewhere': true },
  });
  const report = coexistenceReport(project, { HOME: home });
  assert.equal(report.thumbgateWired, true);
  assert.equal(report.pluginEnabled, true);
  assert.match(formatCoexistence(report), /wired: yes \(Claude Code plugin\)/);
});

test('a disabled or unrelated plugin does not count as wired', () => {
  const home = mkTmp();
  const project = mkTmp();
  writeJson(path.join(home, '.claude', 'settings.json'), {
    enabledPlugins: { 'thumbgate@thumbgate-marketplace': false, 'other@somewhere': true, 'not-thumbgate@x': true },
  });
  const report = coexistenceReport(project, { HOME: home });
  assert.equal(report.thumbgateWired, false);
  assert.equal(report.pluginEnabled, false);
});
