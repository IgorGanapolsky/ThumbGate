'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ensureThumbgateIgnored } = require('../scripts/feedback-paths');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ignore-'));

test('creates .gitignore with .thumbgate/ in a git repo that has none', () => {
  const dir = tmp();
  const r = ensureThumbgateIgnored(dir, { isGitRepo: () => true });
  assert.equal(r.created, true);
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\.thumbgate\/$/m);
});

test('appends once to an existing .gitignore and is idempotent', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules');
  ensureThumbgateIgnored(dir, { isGitRepo: () => true });
  ensureThumbgateIgnored(dir, { isGitRepo: () => true });
  const text = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
  assert.equal(text.match(/^\.thumbgate\/$/gm).length, 1);
  assert.match(text, /^node_modules$/m);
});

test('leaves a .gitignore that already covers .thumbgate alone, and skips non-git folders', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, '.gitignore'), '/.thumbgate\n');
  assert.equal(ensureThumbgateIgnored(dir).changed, false);
  const plain = tmp();
  assert.equal(ensureThumbgateIgnored(plain, { isGitRepo: () => false }).changed, false);
  assert.equal(fs.existsSync(path.join(plain, '.gitignore')), false);
});
