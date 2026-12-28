'use strict';

// The homepage badge reads the newest GitHub release from /v1/version/release, because that is what the
// Claude Code plugin installs (2026-12-11: the site showed npm's 1.93.0 while the plugin installed 1.99.0).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-release-server-'));
process.env.THUMBGATE_FEEDBACK_DIR = root;
process.env.THUMBGATE_API_KEY = require('node:crypto').randomUUID();
process.env.THUMBGATE_OPERATOR_KEY = require('node:crypto').randomUUID();
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { createApiServer, __test__: t } = require('../src/api/server');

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

const offline = async () => { throw new Error('offline'); };
const releaseUrl = 'https://github.com/IgorGanapolsky/ThumbGate/releases/';
const redirect = (location, status = 302) => new Response(null, { status, headers: { location } });

test('a burst on a cold server shares one API request and one official GitHub tag lookup', async () => {
  let api = 0;
  let heads = 0;
  t.setGithubReleaseFetcher(async () => { api++; return offline(); }, {
    fetchHead: async (url, options) => {
      heads++;
      assert.equal(url, releaseUrl + 'latest');
      assert.equal(options.method, 'HEAD');
      assert.equal(options.redirect, 'manual');
      return redirect(releaseUrl + 'tag/v1.2.3');
    },
  });
  const values = await Promise.all(Array.from({ length: 5 }, () => t.getGithubLatestRelease()));
  for (const value of values) assert.deepEqual(value, { version: '1.2.3', publishedAt: null, source: 'github' });
  assert.deepEqual([api, heads], [1, 1]);
});

test('untrusted redirects, draft releases and prereleases cannot become the badge', async () => {
  for (const response of [
    redirect('https://example.invalid/IgorGanapolsky/ThumbGate/releases/tag/v1.2.3'),
    redirect('https://github.com/Other/ThumbGate/releases/tag/v1.2.3'),
    redirect(releaseUrl + 'tag/v1.2.3-rc1'), redirect(releaseUrl + 'tag/v1.2.3?x=1'),
    redirect(releaseUrl + 'tag/v1.2.3', 200),
  ]) {
    t.setGithubReleaseFetcher(offline, { fetchHead: async () => response });
    assert.equal(await t.getGithubLatestRelease(), null);
  }
  for (const invalid of [{ draft: true }, { prerelease: true }, { tag_name: 'nightly' }]) {
    t.setGithubReleaseFetcher(async () => ({ tag_name: 'v1.2.3', ...invalid }));
    assert.equal(await t.getGithubLatestRelease(), null);
  }
});

test('a restart survives upstream failure using only validated last-good metadata and recovers', async (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-release-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'release.json');
  const now = Date.parse('2026-12-15T10:00:00Z');
  const published = '2026-12-11T18:35:06Z';
  t.setGithubReleaseFetcher(async () => ({ tag_name: 'v1.2.3', published_at: published, body: 'discard' }), { cacheFile });
  await t.getGithubLatestRelease(now);
  const saved = fs.readFileSync(cacheFile, 'utf8');
  assert.ok(!saved.includes('discard'));
  let recovered = false;
  t.setGithubReleaseFetcher(async () => recovered ? { tag_name: 'v1.2.4' } : offline(), { cacheFile });
  const later = now + 11 * 60 * 1000;
  assert.deepEqual(await t.getGithubLatestRelease(later), { version: '1.2.3', publishedAt: published, source: 'github', stale: true });
  assert.equal(fs.readFileSync(cacheFile, 'utf8'), saved);
  recovered = true;
  assert.equal((await t.getGithubLatestRelease(later + 60_000)).version, '1.2.4');
  for (const invalid of ['{', saved.replace('1.2.3', 'nightly'), saved.replace('ThumbGate', 'Elsewhere')]) {
    fs.writeFileSync(cacheFile, invalid);
    t.setGithubReleaseFetcher(offline, { cacheFile });
    assert.equal(await t.getGithubLatestRelease(later), null);
  }
  fs.writeFileSync(cacheFile, saved);
  t.setGithubReleaseFetcher(offline, { cacheFile });
  assert.equal(await t.getGithubLatestRelease(now + 8 * 86400000), null);
});

test('GET and HEAD /v1/version/release report verified metadata, never cache an outage', async (ctx) => {
  const server = createApiServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  ctx.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/version/release';
  t.setGithubReleaseFetcher(offline);
  const unavailable = await fetch(url);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await unavailable.json(), { error: 'GitHub releases unavailable' });
  t.setGithubReleaseFetcher(offline, { fetchHead: async () => redirect(releaseUrl + 'tag/v1.2.3') });
  const ok = await fetch(url);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await ok.json(), { version: '1.2.3', publishedAt: null, source: 'github' });
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('a fresh snapshot needs no upstream call and retry backoff does not extend its age', async () => {
  const cacheFile = path.join(root, 'saved-release.json');
  const start = Date.parse('2026-12-12T10:00:00Z');
  const live = { version: '1.2.3', publishedAt: null, source: 'github' };
  t.setGithubReleaseFetcher(async () => ({ tag_name: 'v1.2.3' }), { cacheFile });
  assert.deepEqual(await t.getGithubLatestRelease(start), live);
  let calls = 0;
  t.setGithubReleaseFetcher(async () => { calls++; return offline(); }, { cacheFile });
  assert.deepEqual(await t.getGithubLatestRelease(start + 300_000), live);
  assert.equal(calls, 0);
  assert.deepEqual(await t.getGithubLatestRelease(start + 600_000), { ...live, stale: true });
  assert.equal((await t.getGithubLatestRelease(start + 601_000)).stale, true);
  assert.equal(calls, 1);
  assert.equal(await t.getGithubLatestRelease(start + 8 * 86400000), null);
  assert.equal(calls, 2);
});

test('unwritable cache does not lose a verified release or the known date for its tag', async () => {
  const published = '2026-12-11T18:35:06Z';
  let calls = 0;
  t.setGithubReleaseFetcher(async () => ++calls === 1 ? { tag_name: 'v1.2.3', published_at: published } : offline(), {
    cacheFile: path.join(root, 'missing', 'no-write.json'),
    fetchHead: async () => redirect(releaseUrl + 'tag/v1.2.3'),
  });
  const live = await t.getGithubLatestRelease(1000);
  assert.equal(live.publishedAt, published);
  assert.deepEqual(await t.getGithubLatestRelease(601000), live);
});

test('refresh failures emit sanitized categories only, once per retry window', async () => {
  const events = [];
  const options = {
    onFailure: (...args) => events.push(args),
    fetchHead: async () => redirect('https://example.invalid/private?token=test'),
  };
  t.setGithubReleaseFetcher(async () => { throw new Error('private test error'); }, options);
  assert.equal(await t.getGithubLatestRelease(1000), null);
  assert.equal(await t.getGithubLatestRelease(2000), null);
  assert.deepEqual(events, [['request_failed', 'unavailable']]);
  t.setGithubReleaseFetcher(async () => ({ tag_name: 'v2.0.0', draft: true }), {
    ...options, fetchHead: async () => redirect(releaseUrl + 'tag/v1.2.3'),
  });
  assert.equal((await t.getGithubLatestRelease(3000)).version, '1.2.3');
  assert.deepEqual(events[1], ['invalid_release', 'official_redirect']);
});
