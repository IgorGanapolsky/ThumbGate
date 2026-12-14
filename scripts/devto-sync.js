#!/usr/bin/env node
'use strict';

/**
 * Publish-or-update dev.to articles from markdown files (POSSE: the canonical
 * copy lives on our own site, dev.to carries canonical_url back to it).
 *
 *   DEVTO_API_KEY=... node scripts/devto-sync.js marketing/devto/<slug>.md [...]
 *
 * Each file starts with dev.to front matter (title, published, tags,
 * canonical_url, cover_image). An article already on the account with the same
 * canonical_url (or, failing that, the same title) is updated in place, so a
 * re-run never double-posts. After a publish the public URL must answer 200.
 */

const fs = require('node:fs');

const API = 'https://dev.to/api';

// YAML scalars may be quoted; Forem stores the unquoted value.
function unquote(value) {
  const m = /^(["'])([\s\S]*)\1$/.exec(value);
  if (!m) return value;
  return m[1] === '"' ? m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : m[2].replace(/''/g, "'");
}

function parseFrontMatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
  if (!match) throw new Error('missing dev.to front matter');
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = unquote(kv[2].trim());
  }
  if (!fields.title) throw new Error('front matter has no title');
  return fields;
}

function normalizeUrl(url) {
  return String(url || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
}

function findExisting(articles, fields) {
  const list = Array.isArray(articles) ? articles : [];
  const canonical = normalizeUrl(fields.canonical_url);
  if (canonical) {
    const byCanonical = list.find((a) => normalizeUrl(a.canonical_url) === canonical);
    if (byCanonical) return byCanonical;
  }
  const title = fields.title.trim();
  return list.find((a) => String(a.title || '').trim() === title) || null;
}

async function syncFile(file, { key, fetchImpl = fetch, log = console.log, sleep } = {}) {
  const markdown = fs.readFileSync(file, 'utf8');
  const fields = parseFrontMatter(markdown);
  // Without published: true Forem silently saves a draft; refuse instead.
  if (fields.published !== 'true') throw new Error(`${file}: front matter must say published: true`);
  const headers = {
    'api-key': key,
    'content-type': 'application/json',
    accept: 'application/vnd.forem.api-v1+json',
  };
  const mineRes = await fetchImpl(`${API}/articles/me/all?per_page=1000`, { headers });
  if (mineRes.status !== 200) throw new Error(`dev.to list answered ${mineRes.status}`);
  const existing = findExisting(await mineRes.json(), fields);
  const payload = JSON.stringify({ article: { body_markdown: markdown } });
  const res = existing
    ? await fetchImpl(`${API}/articles/${existing.id}`, { method: 'PUT', headers, body: payload })
    : await fetchImpl(`${API}/articles`, { method: 'POST', headers, body: payload });
  const out = await res.json();
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`dev.to answered ${res.status} for ${file}: ${JSON.stringify(out).slice(0, 300)}`);
  }
  const action = existing ? 'updated' : 'created';
  log(`${action}: ${out.url} (id ${out.id}) from ${file}`);
  if (!out.published) return { action, url: out.url, id: out.id, live: false };
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; i < 12; i += 1) {
    const page = await fetchImpl(out.url, { redirect: 'follow' });
    if (page.status === 200) {
      log(`live (200): ${out.url}`);
      return { action, url: out.url, id: out.id, live: true };
    }
    await wait(10000);
  }
  throw new Error(`public URL did not answer 200: ${out.url}`);
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const files = argv.filter((f) => /^marketing\/devto\/[A-Za-z0-9._/-]+\.md$/.test(f) && fs.existsSync(f));
  if (!files.length) {
    console.log('No dev.to article files to sync.');
    return 0;
  }
  if (!env.DEVTO_API_KEY) throw new Error('DEVTO_API_KEY is empty');
  for (const file of files) await syncFile(file, { key: env.DEVTO_API_KEY });
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { parseFrontMatter, normalizeUrl, findExisting, syncFile, main };
