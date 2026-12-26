'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { summarize, byAgentModel } = require('../scripts/claim-calibration');

const h = (confidence, outcome, extra = {}) => ({ confidence, outcome, groundTruth: 'human-thumb', ...extra });

test('self-grades never enter the score', () => {
  const r = summarize([h(0.9, true), { confidence: 0.9, outcome: true, groundTruth: 'self' }]);
  assert.strictEqual(r.sampleSize, 1);
  assert.strictEqual(r.excludedNotHumanThumb, 1);
});

test('overconfident agent shows ECE and warns on small samples', () => {
  const r = summarize([h(0.95, false), h(0.95, false), h(0.95, true), h(0.95, true)]);
  assert.ok(Math.abs(r.ece - 0.45) < 1e-9);
  assert.match(r.caveat, /anecdotal/);
});

test('coverage at fixed error rate counts only clean top-confidence claims', () => {
  const r = summarize([h(0.99, true), h(0.9, true), h(0.5, false), h(0.4, true)]);
  assert.strictEqual(r.coverageAtMaxError.coverage, 0.5);
});

test('coverage ignores input order inside a confidence tie', () => {
  const rows = (failFirst) => {
    const r = Array.from({ length: 29 }, () => h(0.9, true));
    failFirst ? r.unshift(h(0.9, false)) : r.push(h(0.9, false));
    return r;
  };
  assert.strictEqual(summarize(rows(true)).coverageAtMaxError.coverage, 0);
  assert.strictEqual(summarize(rows(false)).coverageAtMaxError.coverage, 0);
});

test('groups by agent and model, and empty input is safe', () => {
  const g = byAgentModel([h(0.8, true, { agent: 'a', model: 'm' }), h(0.8, false, { agent: 'b', model: 'm' })]);
  assert.deepStrictEqual(Object.keys(g).sort(), ['a/m', 'b/m']);
  assert.strictEqual(summarize([]).ece, null);
});
