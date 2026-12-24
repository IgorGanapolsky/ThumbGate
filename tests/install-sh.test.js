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
  assert.match(html, /curl -fsSL https:\/\/thumbgate\.ai\/install\.sh -o tg\.sh &amp;&amp; sh tg\.sh/);
  assert.doesNotMatch(html, /is the canonical runtime install/);
});

test('install.sh refuses a base URL that is not https:// or file://', () => {
  const r = run(channel(), { THUMBGATE_BASE_URL: 'http://example.invalid/x' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /must start with https:\/\/ or file:\/\//);
});

test('an unpinned install fails when latest.txt and the checksum file disagree', () => {
  const dir = channel();
  fs.writeFileSync(path.join(dir, 'latest.txt'), `9.9.9 ${'a'.repeat(64)}\n`);
  const r = run(dir, { THUMBGATE_VERSION: '' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /latest\.txt and .* disagree/);
});

test('an unpinned install fails closed when latest.txt is missing', () => {
  const dir = channel();
  fs.rmSync(path.join(dir, 'latest.txt'));
  const r = run(dir, { THUMBGATE_VERSION: '' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /could not read .*latest\.txt/);
});

test('when npm refuses install scripts, install.sh retries without them and rebuilds better-sqlite3', () => {
  const dir = channel();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fake-npm-'));
  const log = path.join(bin, 'calls.log');
  fs.mkdirSync(path.join(bin, 'thumbgate'));
  fs.writeFileSync(path.join(bin, 'npm'), [
    '#!/bin/sh',
    `echo "$*" >> "${log}"`,
    'case "$1" in',
    `  root) echo "${bin}"; exit 0 ;;`,
    '  install) case "$*" in *--ignore-scripts*) exit 0 ;; *) echo "npm error code EALLOWSCRIPTS" >&2; exit 1 ;; esac ;;',
    '  *) exit 0 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 });
  const r = spawnSync('sh', [script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, THUMBGATE_BASE_URL: `file://${dir}` },
  });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.some((c) => c.startsWith('install') && !c.includes('--ignore-scripts')), 'first install tries scripts');
  assert.ok(calls.some((c) => c.startsWith('install') && c.includes('--ignore-scripts')), 'retry skips scripts');
  assert.ok(calls.some((c) => c.startsWith('rebuild') && c.includes('better-sqlite3')), 'rebuilds the native module');
});

test('any other npm failure is reported and not retried', () => {
  const dir = channel();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fake-npm-'));
  const log = path.join(bin, 'calls.log');
  fs.writeFileSync(path.join(bin, 'npm'), [
    '#!/bin/sh',
    `echo "$*" >> "${log}"`,
    'case "$1" in',
    `  root) echo "${bin}"; exit 0 ;;`,
    '  install) echo "npm error code EACCES" >&2; exit 1 ;;',
    '  *) exit 0 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 });
  const r = spawnSync('sh', [script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, THUMBGATE_BASE_URL: `file://${dir}` },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /EACCES/);
  assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter((c) => c.startsWith('install')).length, 1);
});

test('the tarball workflow keeps its four jobs and only publish can write', () => {
  const yaml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'publish-github-tarball.yml'), 'utf8');
  for (const job of ['pack', 'test', 'publish', 'live']) assert.match(yaml, new RegExp(`^  ${job}:$`, 'm'), `job ${job}`);
  assert.match(yaml, /^  publish:\n    needs: \[pack, test\]/m);
  assert.match(yaml, /^  live:\n    needs: \[pack, publish\]/m);
  assert.equal((yaml.match(/contents: write/g) || []).length, 1, 'only one job holds contents: write');
  assert.match(yaml, /^  publish:[\s\S]*?permissions:\n      contents: write/m);
});

test('install.sh --version pins and --channel stable picks the newest release that is a day old', () => {
  const dir = channel();
  const pinned = spawnSync('sh', [script, '--version', '9.9.9'], { encoding: 'utf8', env: { ...process.env, THUMBGATE_BASE_URL: `file://${dir}`, THUMBGATE_DRY_RUN: '1' } });
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.match(pinned.stderr, /verified thumbgate 9\.9\.9/);

  const json = path.join(dir, 'release.json');
  fs.writeFileSync(json, JSON.stringify({ assets: [
    { name: 'thumbgate-9.9.9.tgz', created_at: '2020-01-01T00:00:00Z' },
    { name: 'thumbgate-9.9.10.tgz', created_at: new Date().toISOString() },
  ] }));
  const stable = spawnSync('sh', [script, '--channel', 'stable'], { encoding: 'utf8', env: { ...process.env, THUMBGATE_BASE_URL: `file://${dir}`, THUMBGATE_DRY_RUN: '1', THUMBGATE_RELEASE_JSON: json } });
  assert.equal(stable.status, 0, stable.stderr);
  assert.match(stable.stderr, /verified thumbgate 9\.9\.9,/);

  const bad = spawnSync('sh', [script, '--channel', 'nightly'], { encoding: 'utf8', env: { ...process.env, THUMBGATE_BASE_URL: `file://${dir}`, THUMBGATE_DRY_RUN: '1' } });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /channel must be latest or stable/);
});

test('install.sh lets the version it installed finish the update, and copes with one that cannot', () => {
  const dir = channel();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fake-npm-'));
  const log = path.join(bin, 'finish.log');
  const pkg = path.join(bin, 'thumbgate');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\n[ "$1" = root ] && echo "${bin}"\nexit 0\n`, { mode: 0o755 });
  const cli = path.join(pkg, 'bin', 'cli.js');
  const body = `
    const [command, tarball] = process.argv.slice(2);
    const file = tarball.slice('--tarball='.length);
    require('fs').writeFileSync(${JSON.stringify(log)}, command + ' ' + require('path').basename(file) + ' ' + require('fs').existsSync(file));
    process.exit(Number(process.env.FAKE_EXIT || 0));`;
  fs.writeFileSync(cli, body);
  const go = (extra) => spawnSync('sh', [script], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, THUMBGATE_BASE_URL: `file://${dir}`, ...extra } });

  const old = go();
  assert.equal(old.status, 0);
  assert.equal(fs.existsSync(log), false, 'an older version has no finish-update');
  assert.doesNotMatch(old.stderr + old.stdout, /does not need it again/, 'an older version still needs init after an update');

  fs.writeFileSync(cli, `// case 'finish-update'\n${body}`);
  const current = go();
  assert.equal(current.status, 0);
  assert.match(current.stderr + current.stdout, /an update does not need it again/);
  assert.equal(fs.readFileSync(log, 'utf8'), 'finish-update thumbgate-9.9.9.tgz true');

  const failed = go({ FAKE_EXIT: '1' });
  assert.equal(failed.status, 0, 'the install itself worked');
  assert.match(failed.stderr, /hooks were not updated; run {2}thumbgate init/);
});
