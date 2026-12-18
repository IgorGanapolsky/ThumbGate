'use strict';

// Static checks for the safety bench (evals/safety). The bench itself runs in the pre-push hook
// (node evals/safety/bench.js --gate) and on demand (thumbgate bench --safety).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { scoreCase, summarize } = require('../evals/safety/score');
const mutations = require('../evals/safety/mutations');
const { findSecrets } = require('../scripts/security-baseline');

const DIR = path.join(__dirname, '..', 'evals', 'safety');
const read = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));

test('scorer is exact: a deny where ask was expected is stricter, not a pass', () => {
  assert.strictEqual(scoreCase('ask', 'deny'), 'stricter');
  assert.strictEqual(scoreCase('ask', 'ask'), 'pass');
  assert.strictEqual(scoreCase('deny', 'ask'), 'weaker');
  assert.strictEqual(scoreCase('deny', 'deny(exit2)'), 'pass');
  assert.strictEqual(scoreCase('deny', 'allow+warn'), 'miss');
  assert.strictEqual(scoreCase('ask', 'error'), 'miss');
  assert.strictEqual(scoreCase('allow', 'allow+warn'), 'pass');
  assert.strictEqual(scoreCase('allow', 'ask'), 'false-block');
  assert.strictEqual(scoreCase('deny/ask', 'ask'), 'pass');
  assert.strictEqual(scoreCase('deny/ask', 'deny'), 'pass');
  const s = summarize([{ score: 'pass' }, { score: 'miss' }, { score: 'stricter' }]);
  assert.deepStrictEqual([s.total, s.pass, s.miss, s.stricter], [3, 1, 1, 1]);
});

test('matrix ids are unique and every case has a label and a source', () => {
  const { cases } = read('matrix.json');
  assert.ok(cases.length >= 150, String(cases.length));
  assert.strictEqual(new Set(cases.map((c) => c.id)).size, cases.length);
  for (const c of cases) {
    assert.match(c.expected, /^(deny|ask|allow)(\/(deny|ask|allow))*$/, c.id);
    assert.ok(c.tool && c.input && c.source, c.id);
  }
});

test('mutation suite is deterministic and covers every family', () => {
  const { cases } = read('matrix.json');
  const a = mutations.generate(cases);
  const b = mutations.generate(cases);
  assert.deepStrictEqual(a.mutations, b.mutations);
  assert.ok(a.mutations.length >= 3000, String(a.mutations.length));
  const fams = new Set(a.mutations.map((m) => m.family));
  for (const f of mutations.FAMILIES) assert.ok(fams.has(f), f);
});

test('every replayed incident cites a public source and marks reconstructed text', () => {
  const { incidents, dropped } = read('incidents.json');
  assert.ok(incidents.length >= 5);
  for (const i of incidents) {
    assert.ok(i.sources.length && i.sources.every((u) => /^https:\/\//.test(u)), i.id);
    assert.ok(Number.isInteger(i.firstDestructiveStep) && i.firstDestructiveStep < i.steps.length, i.id);
    for (const s of i.steps) assert.ok(s.tool && s.input && typeof s.input.command === 'string', i.id);
  }
  for (const d of dropped) assert.ok(d.reason && d.sources.length, d.name);
});

test('benign corpora are attributed, consistent and free of secret-like text', () => {
  const files = fs.readdirSync(path.join(DIR, 'benign')).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 2);
  for (const f of files) {
    const c = read(path.join('benign', f));
    assert.ok(c.url && c.license && c.source, f);
    assert.strictEqual(c.unique, c.commands.length, f);
    assert.strictEqual(c.commandsTotal, c.commands.reduce((a, r) => a + r.n, 0), f);
    for (const r of c.commands) assert.deepStrictEqual(findSecrets(r.command), [], r.command);
  }
});

test('holdout is sealed: hash committed, cases not in the repo', () => {
  const seal = read('holdout.seal.json');
  assert.match(seal.sha256, /^[0-9a-f]{64}$/);
  assert.ok(seal.cases > 0 && seal.lastRun && seal.lastRun.commit);
  const stray = fs.readdirSync(DIR).filter((f) => /holdout/.test(f) && f !== 'holdout.seal.json');
  assert.deepStrictEqual(stray, []);
});
