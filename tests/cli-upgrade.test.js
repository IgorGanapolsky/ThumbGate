'use strict';

// `npx thumbgate upgrade`: where a free install stands against the caps, what Pro adds, and how to get it.
// Every cap message points at it, so it must work offline in a fresh home and never claim a free feature for Pro.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function runUpgrade(extraEnv = {}, setup) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-upgrade-'));
  if (setup) setup(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_TRIAL: '1', ...extraEnv };
  for (const key of ['THUMBGATE_API_KEY', 'THUMBGATE_NO_RATE_LIMIT', 'THUMBGATE_DEV_SECRET', 'CI', 'GITHUB_ACTIONS']) {
    if (!(key in extraEnv)) delete env[key];
  }
  const res = spawnSync(process.execPath, [CLI, 'upgrade'], { env, cwd: home, encoding: 'utf8', timeout: 30000 });
  fs.rmSync(home, { recursive: true, force: true });
  return res;
}

test('a free install sees its caps, what Pro adds, and the two steps to get it', () => {
  const res = runUpgrade();
  assert.equal(res.status, 0, res.stderr);
  const out = res.stdout;
  assert.match(out, /Thumbs recorded : 0 of 2 today \(0 so far, no total cap\)/);
  assert.match(out, /Learned rules {3}: 3 stay active/);
  assert.match(out, /every learned rule stays active/);
  assert.match(out, /Denying catastrophic commands and secret leaks stays free/);
  assert.match(out, /1\. Buy: https:\/\/thumbgate\.ai\/\S*utm_source=cli_upgrade/);
  assert.match(out, /2\. Activate the key from your receipt: npx thumbgate activate <key>/);
  assert.doesNotMatch(out, /dashboard/i, 'the local dashboard is free, so the Pro list must not sell it');
});

test('a licensed install is told it already has Pro instead of being sold it', () => {
  const res = runUpgrade({ THUMBGATE_API_KEY: 'tg_test_key' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /already has Pro/);
  assert.doesNotMatch(res.stdout, /1\. Buy:/);
});

test('a key activated during the 7-day trial is still told it has Pro, not that the trial ends', () => {
  const res = runUpgrade({ THUMBGATE_API_KEY: 'tg_test_key', THUMBGATE_NO_TRIAL: '0' }, (home) => {
    const id = path.join(home, '.thumbgate', 'install-id');
    fs.mkdirSync(path.dirname(id), { recursive: true });
    fs.writeFileSync(id, 'test-install');
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    fs.utimesSync(id, dayAgo, dayAgo);
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /already has Pro/);
  assert.doesNotMatch(res.stdout, /trial|1\. Buy:/i);
});

test('cap messages point at npx thumbgate upgrade and no longer sell the free dashboard', () => {
  const cli = fs.readFileSync(CLI, 'utf8');
  assert.match(cli, /What Pro adds and how to activate it: npx thumbgate upgrade/);
  assert.doesNotMatch(cli, /Free tier limit reached\. Upgrade to Pro for unlimited/);
  const { UPGRADE_MESSAGE } = require('../scripts/rate-limiter');
  assert.match(UPGRADE_MESSAGE, /the local dashboard is free/);
  assert.match(UPGRADE_MESSAGE, /npx thumbgate upgrade/);
});
