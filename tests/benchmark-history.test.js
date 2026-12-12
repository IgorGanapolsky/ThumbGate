'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildEntry } = require('../scripts/benchmark-history');

test('buildEntry keeps only counts from the arms, with date, sha and version', () => {
  const summary = { arms: {
    'C accumulated feedback': { exact: { n: 10, noticed: 10, anyCheck: 10, refused: 0 }, firstLesson: [{ class: 'warned' }] },
    "C' accumulated, free-tier limits on": { exact: { n: 10, noticed: 3, anyCheck: 3 } },
  } };
  const e = buildEntry(summary, { date: '2026-12-12', sha: 'abc', version: '1.0.0' });
  assert.deepStrictEqual(e.arm_c, { exact: { n: 10, noticed: 10, anyCheck: 10 } });
  assert.strictEqual(e.arm_c_free_limits.exact.noticed, 3);
  assert.strictEqual(e.date, '2026-12-12');
});
