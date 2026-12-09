'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate } = require('../scripts/lesson-budget-sweep');

test('recall is non-decreasing in k and reaches a plateau', () => {
  const r = evaluate();
  for (let i = 1; i < r.curve.length; i += 1) {
    assert.ok(r.curve[i].recall >= r.curve[i - 1].recall);
  }
  assert.equal(r.bestRecall, 1);
  assert.ok(r.plateauK >= 1 && r.plateauK <= r.relevantPerCase);
});

test('default lesson slots sit at or just above the plateau', () => {
  const r = evaluate();
  assert.equal(r.pass, true);
  assert.ok(r.defaultMaxResults >= r.plateauK);
});

test('pass requires full recall, not just a plateau location', () => {
  const r = evaluate();
  assert.equal(r.recallFloor, 1);
  assert.ok(r.perCaseRecallAtDefault.every((c) => c.recall >= r.recallFloor));
});
