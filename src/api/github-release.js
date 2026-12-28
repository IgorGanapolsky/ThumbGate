'use strict';

const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');

const RELEASES = 'https://github.com/IgorGanapolsky/ThumbGate/releases/';
const FRESH_MS = 10 * 60_000;
const RETRY_MS = 30_000;
const MAX_STALE_MS = 7 * 86_400_000;

function parseRelease(doc) {
  if (!doc || doc.draft || doc.prerelease || typeof doc.tag_name !== 'string') return null;
  const version = /^v?(\d{1,10}\.\d{1,10}\.\d{1,10})$/.exec(doc.tag_name)?.[1];
  const publishedAt = doc.published_at ?? null;
  if (!version || (publishedAt !== null && (typeof publishedAt !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(publishedAt)
    || !Number.isFinite(Date.parse(publishedAt))))) return null;
  return { version, publishedAt, source: 'github' };
}

// The website redirect works even when the public REST endpoint is rate-limited.
// Never follow a Location or use a tag from a different repository.
async function fromRedirect(fetchHead) {
  if (!fetchHead) return null;
  const response = await fetchHead(RELEASES + 'latest', {
    method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2500),
  });
  const location = response.headers.get('location');
  const prefix = RELEASES + 'tag/';
  if (![301, 302, 303, 307, 308].includes(response.status) || !location?.startsWith(prefix)) return null;
  return parseRelease({ tag_name: location.slice(prefix.length) });
}

async function readSnapshot(file) {
  if (!file) return null;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 1024) return null;
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    if (data.repository !== RELEASES || !Number.isSafeInteger(data.at)) return null;
    const value = parseRelease(data);
    return value ? { at: data.at, value } : null;
  } catch { return null; }
}

async function saveSnapshot(file, { at, value }) {
  if (!file) return;
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    const row = { repository: RELEASES, at, tag_name: value.version, published_at: value.publishedAt };
    await fs.writeFile(temp, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, file);
  } catch {
    // A read-only or missing data directory must not discard a valid live answer.
    await fs.unlink(temp).catch(() => {});
  }
}

function createGithubReleaseReader(fetchRelease, { fetchHead, cacheFile, onFailure } = {}) {
  let saved;
  let pending;
  let retryAt = 0;

  async function read(now) {
    if (saved === undefined) saved = await readSnapshot(cacheFile);
    if (saved && (now < saved.at || now - saved.at > MAX_STALE_MS)) saved = null;
    if (saved && now - saved.at < FRESH_MS) return saved.value;
    if (now >= retryAt) {
      let value;
      let reason = 'invalid_release';
      try { value = parseRelease(await fetchRelease()); } catch { reason = 'request_failed'; }
      if (!value) {
        value = await fromRedirect(fetchHead).catch(() => null);
        // Log fixed categories only. Never forward upstream URLs, bodies or error messages.
        const fallback = value ? 'official_redirect' : saved ? 'last_good' : 'unavailable';
        onFailure?.(reason, fallback);
      }
      if (value) {
        if (value.publishedAt === null && saved?.value.version === value.version) {
          value.publishedAt = saved.value.publishedAt;
        }
        saved = { at: now, value };
        await saveSnapshot(cacheFile, saved);
        return value;
      }
      retryAt = now + RETRY_MS;
    }
    return saved ? { ...saved.value, stale: true } : null;
  }

  return function latest(now = Date.now()) {
    if (!pending) pending = read(now).finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { createGithubReleaseReader };
