'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts', 'check-signins-survived.js');
const health = (has, extra = {}) => ({ checks: { oauthStore: { persistent: true, lastSaveError: null, unsaved: false, hasSignIns: has, ...extra } } });

function run(before, after) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signins-'));
  const write = (name, value) => {
    const file = path.join(dir, name);
    if (value === undefined) return file; // never written: missing
    if (value === 'DIR') { fs.mkdirSync(file); return file; }
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const result = spawnSync(process.execPath, [script, write('before.json', before), write('after.json', after)], { encoding: 'utf8' });
  return { code: result.status, out: result.stdout };
}

const KEPT = 'No saved sign-ins were lost in the deploy.\n';
const GONE = 'Saved sign-ins existed before the deploy and are gone now.\n';
const UNREADABLE = 'Saved sign-ins existed before the deploy and the after-deploy health could not be read.\n';
const NOT_DURABLE = 'The sign-in store is not durable or failed its last save.\n';
const NO_BASELINE = /^::warning::No baseline/;

test('sign-ins kept, none either side, or the first one appearing: the run passes', () => {
  for (const [b, a] of [[true, true], [false, false], [false, true]]) {
    assert.deepEqual(run(health(b), health(a)), { code: 0, out: KEPT }, `${b} to ${a}`);
  }
});

test('sign-ins that existed before and are gone after fail the run', () => {
  assert.deepEqual(run(health(true), health(false)), { code: 1, out: GONE });
});

test('a before file that is missing, a folder, not JSON or empty is no baseline, not a failure', () => {
  for (const before of [undefined, 'DIR', 'not json', {}]) {
    const r = run(before, health(true));
    assert.equal(r.code, 0);
    assert.match(r.out, NO_BASELINE);
  }
});

test('an after file that cannot be read fails only when sign-ins existed before', () => {
  assert.deepEqual(run(health(true), undefined), { code: 1, out: UNREADABLE });
  assert.deepEqual(run(health(true), 'not json'), { code: 1, out: UNREADABLE });
  const r = run(health(false), undefined);
  assert.equal(r.code, 0);
  assert.match(r.out, NO_BASELINE);
});

test('a store that is not durable or failed to save fails the run even with no baseline', () => {
  assert.deepEqual(run(undefined, health(true, { persistent: false })), { code: 1, out: NOT_DURABLE });
  assert.deepEqual(run(health(true), health(true, { lastSaveError: 'disk full' })), { code: 1, out: NOT_DURABLE });
});

test('gone sign-ins are reported before a durability problem', () => {
  assert.deepEqual(run(health(true), health(false, { persistent: false })), { code: 1, out: GONE });
  assert.deepEqual(run(health(true), 'not json'), { code: 1, out: UNREADABLE });
});

test('the same build answering twice as one process is the old instance: skipped with a warning, never a false pass or fail', () => {
  const same = (uptime, has, sha = 'abc') => ({ ...health(has), buildSha: sha, uptime });
  // 300 s passed between the two snapshots.
  const gap = (before, after) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signins-gap-'));
    const b = path.join(dir, 'before.json');
    const a = path.join(dir, 'after.json');
    fs.writeFileSync(b, JSON.stringify(before));
    fs.writeFileSync(a, JSON.stringify(after));
    fs.utimesSync(b, 1000, 1000);
    fs.utimesSync(a, 1300, 1300);
    const r = spawnSync(process.execPath, [script, b, a], { encoding: 'utf8' });
    return { code: r.status, out: r.stdout };
  };
  const skipped = gap(same(500, true), same(800, false));
  assert.equal(skipped.code, 0);
  assert.match(skipped.out, /^::warning::The after-deploy health still came from the instance/);
  assert.deepEqual(gap(same(500, true), { ...same(800, true), checks: { oauthStore: { persistent: false, lastSaveError: null, hasSignIns: true } } }), { code: 1, out: NOT_DURABLE }, 'durability is still checked when the comparison is skipped');
  assert.deepEqual(gap(same(500, true), { ...same(800, true), checks: { oauthStore: { persistent: true, lastSaveError: 'ENOSPC', hasSignIns: true } } }), { code: 1, out: NOT_DURABLE });
  assert.deepEqual(gap(same(12, true), same(40, false)), { code: 1, out: GONE }, 'a replacement with a few seconds of uptime is a new instance, even above the old uptime');
  assert.deepEqual(gap(same(500, true), same(20, false)), { code: 1, out: GONE });
  assert.deepEqual(gap(same(500, true), same(800, true, 'def')), { code: 0, out: KEPT }, 'a different build is always a new instance');
});
