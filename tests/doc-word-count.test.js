'use strict';

// AGENT-3848: README.md, AGENTS.md and CLAUDE.md stay under their word ceilings on main, and a README that grows by
// 2,000 words fails the check.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { LIMITS, countWords, checkDocs } = require('../scripts/doc-word-count');

const ROOT = path.join(__dirname, '..');

test('the limits are the ones AGENT-3848 set', () => {
  assert.deepEqual({ ...LIMITS }, { 'README.md': 1500, 'AGENTS.md': 3000, 'CLAUDE.md': 1500 });
});

test('words are counted like wc -w', () => {
  assert.equal(countWords(''), 0);
  assert.equal(countWords('one two\nthree\t four  '), 4);
  assert.equal(countWords('`npx thumbgate init` -- [link](https://x.y)'), 5);
});

test('README.md, AGENTS.md and CLAUDE.md are under their limits on this checkout', () => {
  const report = checkDocs();
  for (const r of report.results) assert.ok(r.ok, `${r.file} has ${r.words} words, over its ${r.limit}-word limit`);
});

test('a README that gains 2,000 words fails the check', () => {
  const padded = (file) => {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    return file === 'README.md' ? `${text}\n${'word '.repeat(2000)}` : text;
  };
  const report = checkDocs({ read: padded });
  assert.equal(report.ok, false);
  assert.equal(report.results.find((r) => r.file === 'README.md').ok, false);
});

test('the full README lives in docs/ and the short one links to it', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(fs.existsSync(path.join(ROOT, 'docs', 'README-DETAILS.md')));
  assert.match(readme, /\]\(docs\/README-DETAILS\.md\)/);
});
