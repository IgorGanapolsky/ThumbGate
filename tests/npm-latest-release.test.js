'use strict';

// The homepage badge reads npm's latest release from /v1/version/latest (2026-12-02: the footer said
// 1.70.0 while npm still served 1.69.0, and Igor could not find the latest version on the site).
const test = require('node:test');
const assert = require('node:assert/strict');
const { __test__: t } = require('../src/api/server');

test('reads dist-tags.latest and the publish time, then serves it from a 10-minute cache', async () => {
  let calls = 0;
  t.setNpmLatestFetcher(async () => { calls += 1; return { 'dist-tags': { latest: '1.70.0' }, time: { '1.70.0': '2026-12-02T21:46:00.000Z' } }; });
  const first = await t.getNpmLatestRelease(1000);
  assert.deepEqual(first, { version: '1.70.0', publishedAt: '2026-12-02T21:46:00.000Z', source: 'npm' });
  await t.getNpmLatestRelease(1000 + 9 * 60 * 1000);
  assert.equal(calls, 1, 'cached for 10 minutes');
  await t.getNpmLatestRelease(1000 + 11 * 60 * 1000);
  assert.equal(calls, 2);
});

test('a registry failure keeps the last good answer, and a cold failure returns null', async () => {
  t.setNpmLatestFetcher(async () => ({ 'dist-tags': { latest: '1.70.0' } }));
  await t.getNpmLatestRelease(0);
  t.setNpmLatestFetcher(async () => { throw new Error('offline'); });
  // setNpmLatestFetcher clears the cache, so this is a cold failure.
  assert.equal(await t.getNpmLatestRelease(0), null);
  t.setNpmLatestFetcher(async () => ({ 'dist-tags': { latest: 'not-a-version' } }));
  assert.equal(await t.getNpmLatestRelease(0), null);
});

test('the date is that version\'s publish time, never the package modified time', async () => {
  // Search can lag a fresh publish and report the previous version: no date beats a wrong one.
  t.setNpmLatestFetcher(async () => ({ 'dist-tags': { latest: '1.71.0' }, modified: '2026-12-03T00:00:00.000Z', time: { '1.70.0': '2026-12-02T21:46:00.000Z' } }));
  assert.deepEqual(await t.getNpmLatestRelease(0), { version: '1.71.0', publishedAt: null, source: 'npm' });
});
