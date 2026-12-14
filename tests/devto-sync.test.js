'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseFrontMatter, findExisting, syncFile } = require('../scripts/devto-sync');

const ARTICLE = [
  '---',
  'title: Keys in agent logs',
  'published: true',
  'canonical_url: https://macyolosafeguards.io/redact-api-keys-from-agent-logs/',
  '---',
  '',
  'Body.',
  '',
].join('\n');

function tmpArticle() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'devto-')), 'a.md');
  fs.writeFileSync(file, ARTICLE);
  return file;
}

function fakeFetch(existing) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (url.includes('/articles/me/all')) return { status: 200, json: async () => existing };
    if (url.startsWith('https://dev.to/api/articles')) {
      return { status: opts.method === 'POST' ? 201 : 200, json: async () => ({ id: 7, url: 'https://dev.to/x/keys-1', published: true }) };
    }
    return { status: 200, json: async () => ({}) };
  };
  return { impl, calls };
}

test('parseFrontMatter reads title and canonical_url, rejects files without front matter', () => {
  const fields = parseFrontMatter(ARTICLE);
  assert.equal(fields.title, 'Keys in agent logs');
  assert.equal(fields.canonical_url, 'https://macyolosafeguards.io/redact-api-keys-from-agent-logs/');
  assert.throws(() => parseFrontMatter('no front matter'), /front matter/);
});

test('parseFrontMatter unquotes YAML titles so an existing post is recognised', () => {
  const quoted = ARTICLE.replace('title: Keys in agent logs', 'title: "Keys in agent logs"');
  assert.equal(parseFrontMatter(quoted).title, 'Keys in agent logs');
  assert.equal(parseFrontMatter(ARTICLE.replace('title: Keys in agent logs', "title: 'It''s here'")).title, "It's here");
  const fields = parseFrontMatter(quoted.replace(/canonical_url:.*\n/, ''));
  assert.equal(findExisting([{ id: 9, title: 'Keys in agent logs' }], fields).id, 9);
});

test('findExisting matches canonical_url ignoring query, trailing slash and case', () => {
  const fields = parseFrontMatter(ARTICLE);
  const hit = findExisting([{ id: 1, title: 'Other', canonical_url: 'https://MacYoloSafeguards.io/redact-api-keys-from-agent-logs?utm=x' }], fields);
  assert.equal(hit.id, 1);
  assert.equal(findExisting([{ id: 2, title: 'Keys in agent logs', canonical_url: null }], fields).id, 2);
  assert.equal(findExisting([{ id: 3, title: 'Unrelated', canonical_url: 'https://example.com/' }], fields), null);
});

test('syncFile creates a new article once and checks it is live', async () => {
  const { impl, calls } = fakeFetch([]);
  const result = await syncFile(tmpArticle(), { key: 'k', fetchImpl: impl, log: () => {}, sleep: async () => {} });
  assert.deepEqual(result, { action: 'created', url: 'https://dev.to/x/keys-1', id: 7, live: true });
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
});

test('syncFile updates the existing article instead of posting a duplicate', async () => {
  const { impl, calls } = fakeFetch([{ id: 42, title: 'Keys in agent logs', canonical_url: 'https://macyolosafeguards.io/redact-api-keys-from-agent-logs/' }]);
  const result = await syncFile(tmpArticle(), { key: 'k', fetchImpl: impl, log: () => {}, sleep: async () => {} });
  assert.equal(result.action, 'updated');
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
  assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/articles/42')));
});

test('syncFile refuses a file not marked published: true, before any API call', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'devto-')), 'draft.md');
  fs.writeFileSync(file, ARTICLE.replace('published: true', 'published: false'));
  let calls = 0;
  await assert.rejects(syncFile(file, { key: 'k', fetchImpl: async () => { calls += 1; } }), /published: true/);
  assert.equal(calls, 0);
});
