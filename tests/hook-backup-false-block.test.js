'use strict';
// Field report 2026-12-16: the agent-config gate hard-denied `cp hook.py .hook.py.bak-<date>` inside the user's own
// ~/.claude/hooks/<name>/ folder, and every edit to a hook was a dead end. Backups are not hooks; hooks the person owns ask.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const baseline = require('../scripts/security-baseline');

const HOME = os.homedir();
const CWD = path.join(os.tmpdir(), 'tg-hook-backup-proj');
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command }, cwd: CWD });
const decide = (input) => baseline.evaluateSecurityBaseline(input, { env: { HOME } });

test('a backup copy inside the user\'s own hooks folder is allowed', () => {
  for (const cmd of [
    'cd ~/.claude/hooks/my-gate && cp check.py ~/.claude/hooks/my-gate/.check.py.bak-20261216-me',
    'cp ~/.claude/hooks/my-gate/check.py ~/.claude/hooks/my-gate/check.py.orig',
    'cp ~/.claude/hooks/my-gate/check.py ~/.claude/hooks/my-gate/check.py~',
    'cp .claude/hooks/lint.sh .claude/hooks/lint.sh.bak',
  ]) assert.equal(decide(bash(cmd)).decision, 'allow', cmd);
});

test('a runnable file that only looks like a backup is not exempt', () => {
  for (const cmd of [
    'cp x.py ~/.claude/hooks/my-gate/check.bak.py',
    'cp x.py ~/.claude/hooks/my-gate/old.py',
    'cp x.py ~/.claude/hooks/my-gate/check.bak-1.py',
  ]) assert.notEqual(decide(bash(cmd)).decision, 'allow', cmd);
});

test('editing a hook the person owns asks (approvable) instead of denying', () => {
  const r = decide({ tool_name: 'Edit', tool_input: { file_path: path.join(HOME, '.claude/hooks/my-gate/check.py'), old_string: 'a', new_string: 'b' }, cwd: CWD });
  assert.equal(r.decision, 'ask');
  assert.equal(r.top.gate, 'tg-sec-user-hook-edit');
  assert.match(r.top.message, /Approve this prompt/);
});

test('the settings file and ThumbGate\'s own hooks still deny, and the message says how the person approves', () => {
  for (const f of ['.claude/settings.json', '.claude/hooks/thumbgate-gate.js', '.claude/hooks/thumbgate-gate.js.bak']) {
    const r = decide({ tool_name: 'Write', tool_input: { file_path: path.join(HOME, f), content: 'x' }, cwd: CWD });
    assert.equal(r.decision, 'deny', f);
    assert.match(r.top.message, /type ! before it/, f);
  }
});

test('mv into a backup name still denies: it removes the live file (review finding on PR 6506)', () => {
  for (const cmd of ['mv ~/.claude/settings.json ~/.claude/hooks/settings.json.bak', 'mv ~/.claude/hooks/thumbgate-gate.js ~/.claude/hooks/thumbgate-gate.js.bak']) {
    assert.equal(decide(bash(cmd)).decision, 'deny', cmd);
  }
});

test('a link into a backup name still denies: a later write would follow it (review finding on PR 6506)', () => {
  for (const cmd of ['ln -s ~/.claude/settings.json ~/.claude/hooks/settings.bak', 'cp -s ~/.claude/settings.json ~/.claude/hooks/settings.bak', 'cp -l ~/.claude/settings.json ~/.claude/hooks/settings.bak', 'ln ~/.claude/settings.json ~/.claude/hooks/settings.bak']) {
    assert.notEqual(decide(bash(cmd)).decision, 'allow', cmd);
  }
});

test('rsync that removes its source into a backup name still denies (review finding on PR 6506)', () => {
  for (const cmd of ['rsync --remove-source-files ~/.claude/settings.json ~/.claude/hooks/settings.json.bak', 'rsync -a --remove-sent-files ~/.claude/hooks/thumbgate-gate.js ~/.claude/hooks/thumbgate-gate.js.bak']) {
    assert.notEqual(decide(bash(cmd)).decision, 'allow', cmd);
  }
  assert.equal(decide(bash('rsync -a ~/.claude/hooks/my-gate/check.py ~/.claude/hooks/my-gate/check.py.bak')).decision, 'allow');
});
