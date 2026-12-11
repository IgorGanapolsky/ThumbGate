'use strict';

// The homepage badge reads the newest GitHub release from /v1/version/release, because that is what the
// Claude Code plugin installs (2026-12-11: the site showed npm's 1.93.0 while the plugin installed 1.99.0).
const test = require('node:test');
const assert = require('node:assert/strict');
const { __test__: t } = require('../src/api/server');

test('reads the release tag and publish time, then serves it from a 10-minute cache', async () => {
  let calls = 0;
  t.setGithubReleaseFetcher(async () => { calls += 1; return { tag_name: 'v1.99.0', published_at: '2026-12-11T18:35:06Z' }; });
  assert.deepEqual(await t.getGithubLatestRelease(1000), { version: '1.99.0', publishedAt: '2026-12-11T18:35:06Z', source: 'github' });
  await t.getGithubLatestRelease(1000 + 9 * 60 * 1000);
  assert.equal(calls, 1, 'cached for 10 minutes');
  await t.getGithubLatestRelease(1000 + 11 * 60 * 1000);
  assert.equal(calls, 2);
});

test('a GitHub failure keeps the last good answer, and a cold failure or a bad tag returns null', async () => {
  t.setGithubReleaseFetcher(async () => ({ tag_name: 'v1.99.0' }));
  const now = 5000;
  await t.getGithubLatestRelease(now);
  t.setGithubReleaseFetcher(async () => { throw new Error('offline'); });
  assert.equal(await t.getGithubLatestRelease(now), null, 'setGithubReleaseFetcher clears the cache');
  t.setGithubReleaseFetcher(async () => ({ tag_name: 'nightly' }));
  assert.equal(await t.getGithubLatestRelease(now), null);
});
