'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');

function gitLsFiles(patterns = []) {
  return execFileSync('git', ['ls-files', '-z', ...patterns], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  }).split('\0').filter(Boolean);
}

test('public repo excludes agent scratchpads and local runtime state', () => {
  const tracked = gitLsFiles([
    '.claude/implementation-notes/*',
    '.claude/ralph/*',
    '.claude/memory/feedback/*',
    '.claude/*.lock',
  ]).filter((file) => fs.existsSync(path.join(PROJECT_ROOT, file)));

  const allowed = new Set(['.claude/memory/feedback/.gitkeep']);
  const leaked = tracked.filter((file) => !allowed.has(file));
  assert.deepEqual(leaked, [], `tracked private/operator artifacts must be removed: ${leaked.join(', ')}`);
});

test('public repo does not ship the retired social-engagement workflow', () => {
  assert.equal(
    fs.existsSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'social-engagement-hourly.yml')),
    false,
    'public scheduled/manual social-engagement workflow exposes growth automation and should stay private',
  );
});

test('public repo blocks reputation-damaging internal scratchpad phrases', () => {
  const files = gitLsFiles();
  const blocked = [
    /CEO frustrated with months of engineering and \$0 revenue/i,
    /Task 4:\s*High-ROI Content Package/i,
    /Draft ready-to-post content for Reddit, HN, and Discord/i,
  ];
  const hits = [];

  for (const file of files) {
    if (file === 'tests/public-repo-hygiene.test.js') continue;
    const abs = path.join(PROJECT_ROOT, file);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
    let text = '';
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    for (const pattern of blocked) {
      if (pattern.test(text)) hits.push(`${file}: ${pattern}`);
    }
  }

  assert.deepEqual(hits, [], `public repo contains internal scratchpad phrasing: ${hits.join('; ')}`);
});

test('public repo does not track sales lead lists, outreach targets, or the do-not-contact seed', () => {
  // 2026-12-20 IP moat fix: these name leads, target companies, buyers and
  // do-not-contact people. They live in private storage, never in public main.
  const forbidden = [
    'docs/business/OUTREACH_TARGETS.md',
    'docs/commercial/sales/apollo-buyer-search.json',
    'config/outreach-seed.json',
  ];
  const tracked = new Set(gitLsFiles());
  const leaked = forbidden.filter((file) => tracked.has(file));
  assert.deepEqual(leaked, [], `commercial/lead data must not be tracked in the public repo: ${leaked.join(', ')}`);

  const salesDir = [...tracked].filter((file) => file.startsWith('docs/commercial/sales/'));
  assert.deepEqual(salesDir, [], `docs/commercial/sales/ must stay private: ${salesDir.join(', ')}`);
});

test('outreach generators do not write lead lists back into tracked public docs', () => {
  const { DEFAULT_DOCS_PATH } = require('../scripts/github-outreach');
  const resolvedDefault = path.resolve(DEFAULT_DOCS_PATH);
  const publicDocsDir = path.join(PROJECT_ROOT, 'docs') + path.sep;
  assert.equal(
    resolvedDefault.startsWith(publicDocsDir),
    false,
    `github-outreach DEFAULT_DOCS_PATH must stay outside public docs/: ${resolvedDefault}`,
  );

  // Also ensure the synthetic DNC fixture uses only RFC-2606 reserved example/invalid domains.
  const fixture = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'tests', 'fixtures', 'outreach-seed.fixture.json'), 'utf8'));
  const reserved = /(?:^|\.)(?:example|invalid|example\.(?:com|org|net))$/i;
  for (const contact of fixture.contacts || []) {
    for (const d of contact.domains || []) {
      assert.match(d, reserved, `fixture domain must be synthetic RFC-2606 reserved: ${d}`);
    }
    for (const addr of contact.addresses || []) {
      const host = String(addr).split('@')[1] || '';
      assert.match(host, reserved, `fixture address must be synthetic RFC-2606 reserved: ${addr}`);
    }
  }
});
