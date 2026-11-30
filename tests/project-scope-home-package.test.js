'use strict';

// 2026-11-30 field report: ~/package.json named "qoder" labelled every project under the home folder "qoder".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('the project name never comes from a package.json in the home folder or above the repo', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-home-'));
  fs.writeFileSync(path.join(home, 'package.json'), JSON.stringify({ name: 'qoder' }));
  const repo = path.join(home, 'workspace', 'projects', 'agent-coordination');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  const outer = path.join(home, 'workspace');
  fs.writeFileSync(path.join(outer, 'package.json'), JSON.stringify({ name: 'outer-monorepo' }));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const { resolveProjectFromCwd } = require('../scripts/project-scope');
    assert.equal(resolveProjectFromCwd(path.join(repo, 'src'), { noCache: true }), 'agent-coordination');
    assert.equal(resolveProjectFromCwd(repo, { noCache: true }), 'agent-coordination');
    assert.notEqual(resolveProjectFromCwd(home, { noCache: true }), 'qoder');
  } finally {
    process.env.HOME = saved;
  }
});

test('init --dry-run writes nothing in the project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dry-'));
  execFileSync('git', ['init', '-q', dir]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dry-home-'));
  execFileSync('node', [path.join(__dirname, '..', 'bin', 'cli.js'), 'init', '--dry-run'], {
    cwd: dir, env: { ...process.env, HOME: home, THUMBGATE_NO_NUDGE: '1' }, encoding: 'utf8', timeout: 120000,
  });
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f !== '.git'), []);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'settings.json')), false);
});
