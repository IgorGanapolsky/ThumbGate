'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { uninstall, candidateFiles, writeUninstallMarker, REINSTALL_LINE } = require('../scripts/uninstall.js');
test('kiro bridge fails open when binary missing', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname,'..','scripts','kiro-pretool-bridge.cjs')], { input:'{}', encoding:'utf8', env:{...process.env, THUMBGATE_BIN:'/nonexistent/thumbgate'} });
  assert.strictEqual(r.status, 0);
});
test('kiro bridge fails open when binary slow', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'tg-')); const slow = path.join(dir,'slow'); fs.writeFileSync(slow,'#!/bin/sh\nsleep 5\n',{mode:0o755});
  const r = spawnSync(process.execPath, [path.join(__dirname,'..','scripts','kiro-pretool-bridge.cjs')], { input:'{}', encoding:'utf8', env:{...process.env, THUMBGATE_BIN:slow, THUMBGATE_BRIDGE_TIMEOUT_MS:'200'} });
  assert.strictEqual(r.status, 0);
});
test('uninstall dry-run includes kiro hooks, no reinstall push', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'tg-home-'));
  fs.mkdirSync(path.join(home,'.kiro','hooks'),{recursive:true});
  fs.writeFileSync(path.join(home,'.kiro','hooks','thumbgate.json'), JSON.stringify({hooks:{PreToolUse:[{matcher:'.*',hooks:[{command:'node thumbgate-pretool-bridge.cjs'}]}]}}));
  assert.ok(candidateFiles({home, projectDir:home}).some(f=>f.includes('.kiro')));
  const res = uninstall({dryRun:true, home, projectDir:home});
  assert.ok(res.changes.some(c=>c.file.includes('.kiro') && c.removed.length));
  assert.strictEqual(REINSTALL_LINE, '');
});
test('human marker is audited removal-only', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'tg-home-'));
  const m = writeUninstallMarker(home);
  assert.strictEqual(m.scope,'removal-only'); assert.ok(m.expiresAt > Date.now());
  assert.ok(fs.existsSync(path.join(home,'.thumbgate','uninstall-audit.log')));
});
