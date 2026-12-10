'use strict';
// public/install.sh installs from a GitHub release tarball without the npm registry for ThumbGate itself.
// These tests run it against a local file:// channel: a bad checksum must install nothing, a good one must verify.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'public', 'install.sh');

function channel(sha) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-install-sh-'));
  const body = Buffer.from('not a real tarball');
  fs.writeFileSync(path.join(dir, 'thumbgate-9.9.9.tgz'), body);
  const real = crypto.createHash('sha256').update(body).digest('hex');
  fs.writeFileSync(path.join(dir, 'thumbgate-9.9.9.tgz.sha256'), `${sha || real}\n`);
  fs.writeFileSync(path.join(dir, 'latest.txt'), `9.9.9 ${sha || real}\n`);
  return dir;
}

function run(dir, extra = {}) {
  return spawnSync('sh', [script], {
    encoding: 'utf8',
    env: { ...process.env, THUMBGATE_BASE_URL: `file://${dir}`, THUMBGATE_DRY_RUN: '1', ...extra },
  });
}

test('install.sh verifies a matching SHA-256 and picks the version from latest.txt', () => {
  const r = run(channel());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /SHA-256 verified/);
  assert.match(r.stderr, /verified thumbgate 9\.9\.9, not installing/);
});

test('install.sh refuses a tarball whose SHA-256 does not match', () => {
  const r = run(channel('0'.repeat(64)));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /SHA-256 mismatch/);
  assert.match(r.stderr, /Nothing was installed/);
});

test('install.sh rejects a version string that is not x.y.z', () => {
  const r = run(channel(), { THUMBGATE_VERSION: '1.0.0/../../x' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unexpected version/);
});

test('install page offers the installer and does not claim npm has the newest build', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'install.html'), 'utf8');
  assert.match(html, /curl -fsSL https:\/\/thumbgate\.ai\/install\.sh \| sh/);
  assert.doesNotMatch(html, /is the canonical runtime install/);
});
