'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('Thompson doc is truthful: bandit, not Bayesian optimization, not hard gate', () => {
  const doc = read('docs/THOMPSON-SAMPLING.md');
  assert.match(doc, /Beta-Bernoulli/);
  assert.match(doc, /Not Bayesian optimization/);
  assert.match(doc, /never decides whether a/);
  assert.match(doc, /scripts\/thompson-sampling\.js/);
});

test('homepage and README showcase Thompson Sampling', () => {
  assert.match(read('public/index.html'), /Thompson Sampling/);
  assert.match(read('README.md'), /Thompson Sampling/);
});

test('first article draft exists with canonical pricing', () => {
  const post = read('docs/articles/thompson-sampling-agent-guardrails.md');
  assert.match(post, /Thompson Sampling/);
  assert.match(post, /Pro \$19\/mo, Team \$24\/seat\/mo/);
});
