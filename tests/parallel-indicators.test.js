'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { weeklyReport, weekKey } = require('../scripts/parallel-indicators');

const H = 3600000;
const now = Date.now();
const mk = (hAgo, subject, files) => ({ ts: now - hAgo * H, subject, files, sha: subject });

test('weekKey returns the Monday of the week', () => {
  assert.equal(weekKey(Date.UTC(2026, 11, 16)), '2026-12-14');
});

test('reverts and quick same-file fixes count as rework, plain changes do not', () => {
  const changes = [
    mk(30, 'feat: add x (#1)', ['a.js']),
    mk(20, 'fix: x edge case (#2)', ['a.js']),
    mk(10, 'feat: other (#3)', ['b.js']),
    mk(5, 'Revert "feat: other" (#4)', ['b.js']),
  ];
  const rows = weeklyReport(changes, 4, 72);
  const merged = rows.reduce((s, r) => s + r.merged, 0);
  const reworked = rows.reduce((s, r) => s + r.reworked, 0);
  assert.equal(merged, 4);
  assert.equal(reworked, 2);
});

test('a fix on an unrelated file or outside the window is not rework', () => {
  const changes = [
    mk(500, 'feat: old (#1)', ['a.js']),
    mk(2, 'fix: unrelated (#2)', ['z.js']),
    mk(1, 'fix: old file, too late (#3)', ['a.js']),
  ];
  const rows = weeklyReport(changes, 4, 72);
  assert.equal(rows.reduce((s, r) => s + r.reworked, 0), 0);
});

test('squash subjects with trailing CI annotations still count as merged changes', () => {
  const { SQUASH_RE } = require('../scripts/parallel-indicators');
  assert.ok(SQUASH_RE.test('fix(security): close gaps (#6474) [skip ci]'));
  assert.ok(SQUASH_RE.test('feat: x (#1)'));
  assert.ok(!SQUASH_RE.test('chore: no pr number'));
});
