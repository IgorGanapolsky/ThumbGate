const test = require('node:test');
const assert = require('node:assert/strict');
const { decideLessonKeep } = require('../scripts/lesson-keep-guard');

test('keeps baseline when gain is under the threshold', () => {
  const r = decideLessonKeep({ baseline: { macroF1: 0.8, falsePositives: 1 }, candidate: { macroF1: 0.81, falsePositives: 1 } });
  assert.equal(r.keep, 'baseline');
});

test('keeps candidate when it clearly beats baseline', () => {
  const r = decideLessonKeep({ baseline: { macroF1: 0.7, falsePositives: 1 }, candidate: { macroF1: 0.8, falsePositives: 1 } });
  assert.equal(r.keep, 'candidate');
  assert.equal(r.gain, 0.1);
});

test('keeps baseline when the candidate over-blocks more', () => {
  const r = decideLessonKeep({ baseline: { macroF1: 0.7, falsePositives: 1 }, candidate: { macroF1: 0.9, falsePositives: 3 } });
  assert.equal(r.keep, 'baseline');
});

test('keeps baseline when a score is missing', () => {
  assert.equal(decideLessonKeep({ baseline: {}, candidate: { macroF1: 1 } }).keep, 'baseline');
  assert.equal(decideLessonKeep().keep, 'baseline');
});

test('falls back to f1 when macroF1 is absent', () => {
  const r = decideLessonKeep({ baseline: { f1: 0.5, falsePositives: 0 }, candidate: { f1: 0.9, falsePositives: 0 } });
  assert.equal(r.keep, 'candidate');
});
