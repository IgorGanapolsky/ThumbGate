'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { autoModeReport, formatAutoMode, BROAD_ALLOW } = require('../scripts/auto-mode-doctor');

function project(settings, local) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-auto-mode-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-auto-home-'));
  fs.mkdirSync(path.join(root, '.claude'));
  if (settings) fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify(settings));
  if (local) fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), local);
  return { root, env: { HOME: home, THUMBGATE_AUTO_APPROVE: '0', THUMBGATE_FEEDBACK_DIR: path.join(root, '.thumbgate') } };
}

test('unpinned mode says new sessions may start in auto mode', () => {
  const { root, env } = project({});
  const r = autoModeReport(root, env, 'linux');
  assert.equal(r.defaultMode, null);
  assert.equal(r.autoModeLikely, true);
  assert.match(r.mode, /not pinned/);
  assert.match(formatAutoMode(r), /PreToolUse hook runs before the auto-mode classifier/);
});

test('a pinned defaultMode and disableAutoMode are reported', () => {
  const a = project({ permissions: { defaultMode: 'acceptEdits' } });
  const r = autoModeReport(a.root, a.env, 'linux');
  assert.equal(r.defaultMode, 'acceptEdits');
  assert.equal(r.autoModeLikely, false);
  const b = project({ permissions: { disableAutoMode: 'disable' } });
  assert.equal(autoModeReport(b.root, b.env, 'linux').disableAutoMode, true);
});

test('broad interpreter allow rules are flagged; narrow ones are not', () => {
  for (const rule of ['Bash(python:*)', 'Bash(node:*)', 'Bash(*)', 'Bash', 'Bash(npx:*)', 'Bash(python3 *)']) {
    assert.equal(BROAD_ALLOW.test(rule), true, rule);
  }
  for (const rule of ['Bash(npm test:*)', 'Bash(git status)', 'Read', 'Bash(node scripts/x.js)']) {
    assert.equal(BROAD_ALLOW.test(rule), false, rule);
  }
  const { root, env } = project({ permissions: { allow: ['Bash(python:*)', 'Bash(git status)'] } });
  const r = autoModeReport(root, env, 'linux');
  assert.deepEqual(r.broadAllowRules.map((b) => b.rule), ['Bash(python:*)']);
  assert.match(r.warnings[0], /sets rules like this aside in auto mode/);
});

test('CLAUDE_CONFIG_DIR is where user settings are read from', () => {
  const { root, env } = project({});
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-auto-profile-'));
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits', allow: ['Bash(python:*)'] } }));
  const r = autoModeReport(root, { ...env, CLAUDE_CONFIG_DIR: profile }, 'linux');
  assert.equal(r.defaultMode, 'acceptEdits');
  assert.equal(r.autoModeLikely, false);
  assert.deepEqual(r.broadAllowRules.map((b) => b.rule), ['Bash(python:*)']);
});

test('invalid JSON is reported, not thrown', () => {
  const { root, env } = project(null, '{not json');
  assert.match(formatAutoMode(autoModeReport(root, env, 'linux')), /Could not parse/);
});
