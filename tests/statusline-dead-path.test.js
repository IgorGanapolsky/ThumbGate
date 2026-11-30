'use strict';

// 2026-11-30 field report: ~/.claude/settings.local.json ran a ThumbGate status line from a deleted worktree
// (~/workspace/.thumbgate-worktrees/dead-hook-path/bin/cli.js), so it rendered nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { repairDeadStatusLine, statusLineScriptMissing } = require('../scripts/auto-wire-hooks');

test('a dead ThumbGate status line is repointed; a live or foreign one is left alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-dead-'));
  const desired = 'node /opt/thumbgate/bin/cli.js statusline-render';
  const file = path.join(dir, 'settings.local.json');
  const dead = 'node ~/workspace/.thumbgate-worktrees/dead-hook-path/bin/cli.js statusline-render';
  assert.equal(statusLineScriptMissing(dead), true);
  fs.writeFileSync(file, JSON.stringify({ statusLine: { type: 'command', command: dead }, other: 1 }));
  assert.equal(repairDeadStatusLine(file, desired, false), true);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.statusLine.command, desired);
  assert.equal(after.other, 1);

  const live = path.join(dir, 'thumbgate-status.sh');
  fs.writeFileSync(live, '#!/bin/sh\n');
  fs.writeFileSync(file, JSON.stringify({ statusLine: { type: 'command', command: `bash ${live}` } }));
  assert.equal(repairDeadStatusLine(file, desired, false), false);
  fs.writeFileSync(file, JSON.stringify({ statusLine: { type: 'command', command: 'node /gone/other-tool.js' } }));
  assert.equal(repairDeadStatusLine(file, desired, false), false);
});

test('doctor can tell which ThumbGate version a status line or hook runs', () => {
  const { thumbgateVersionForCommand } = require('../scripts/auto-wire-hooks');
  assert.equal(thumbgateVersionForCommand('npx -y thumbgate@1.55.0 statusline-render'), '1.55.0');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-ver-'));
  const pkgDir = path.join(dir, 'node_modules', 'thumbgate');
  fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'thumbgate', version: '1.54.1' }));
  fs.writeFileSync(path.join(pkgDir, 'bin', 'cli.js'), '');
  assert.equal(thumbgateVersionForCommand(`node ${path.join(pkgDir, 'bin', 'cli.js')} hook-pre-tool-use`), '1.54.1');
  assert.equal(thumbgateVersionForCommand('thumbgate statusline-render'), null);
});
