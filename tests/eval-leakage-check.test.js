const test = require('node:test');
const assert = require('node:assert/strict');
const { findEvalLeakage } = require('../scripts/eval-leakage-check');

test('flags an eval command that a lesson quotes verbatim', () => {
  const r = findEvalLeakage({
    evalCases: [{ id: 'c1', command: 'rm -rf build dist cache' }],
    lessons: [{ id: 'l1', text: 'rm -rf build dist cache' }],
  });
  assert.equal(r.clean, false);
  assert.deepEqual(r.leaks[0], { caseId: 'c1', lessonId: 'l1', similarity: 1 });
});

test('does not flag unrelated cases', () => {
  const r = findEvalLeakage({
    evalCases: [{ id: 'c1', command: 'npm test' }],
    lessons: [{ id: 'l1', text: 'never delete the build folder' }],
  });
  assert.equal(r.clean, true);
});

test('handles empty input', () => {
  assert.equal(findEvalLeakage().clean, true);
  assert.equal(findEvalLeakage({ evalCases: [{ command: '' }], lessons: [{ text: '' }] }).clean, true);
});

test('threshold is respected', () => {
  const input = { evalCases: [{ id: 'c', command: 'rm -rf build dist cache' }], lessons: [{ id: 'l', text: 'rm -rf build dist' }] };
  assert.equal(findEvalLeakage({ ...input, threshold: 0.9 }).clean, true);
  assert.equal(findEvalLeakage({ ...input, threshold: 0.5 }).clean, false);
});
