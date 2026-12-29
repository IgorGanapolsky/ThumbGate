'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyPr, triagePrs, formatMarkdown } = require('../scripts/pr-drain-triage');

const NOW = Date.parse('2026-12-29T16:00:00Z');

test('classifyPr routes merge-ready, idle green drafts, hung CI, stale conflicts, and holds accurately', () => {
  const base = {
    title: 'fix: sample',
    isDraft: false,
    branch: 'fix/sample',
    base: 'main',
    updatedAt: '2026-12-29T15:30:00Z',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    labels: [],
    unresolvedThreads: 0,
    failed: [],
    pending: [],
    passed: ['CI full suite'],
  };

  assert.equal(classifyPr({ ...base, number: 1 }, NOW).bucket, 'MERGE_READY');
  assert.equal(classifyPr({ ...base, number: 2, isDraft: true, updatedAt: '2026-12-29T12:00:00Z' }, NOW).bucket, 'GREEN_IDLE_DRAFT');
  assert.equal(classifyPr({ ...base, number: 3, pending: [{ name: 'CI test shard 3', startedAt: '2026-12-29T14:30:00Z' }] }, NOW).bucket, 'HUNG_CI_RESCUE');
  assert.equal(classifyPr({ ...base, number: 4, mergeable: 'CONFLICTING', updatedAt: '2026-12-23T12:00:00Z' }, NOW).bucket, 'STALE_5D');
  assert.equal(classifyPr({ ...base, number: 5, labels: ['do-not-merge'] }, NOW).bucket, 'HELD');
  assert.equal(classifyPr({ ...base, number: 6, title: 'Checkout draft (do not merge)' }, NOW).bucket, 'HELD');
  assert.equal(classifyPr({ ...base, number: 7, unresolvedThreads: 2 }, NOW).bucket, 'NEEDS_FIX');
});

test('triagePrs aggregates buckets and formats actionable markdown', () => {
  const report = triagePrs(
    [
      { number: 10, title: 'ready fix', isDraft: false, branch: 'b1', base: 'main', updatedAt: '2026-12-29T15:00:00Z', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', labels: [], unresolvedThreads: 0, failed: [], pending: [], passed: ['CI full suite'] },
      { number: 11, title: 'hung pr', isDraft: true, branch: 'b2', base: 'main', updatedAt: '2026-12-29T14:00:00Z', mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE', labels: [], unresolvedThreads: 0, failed: [], pending: [{ name: 'CI test shard 3', startedAt: '2026-12-29T14:30:00Z' }], passed: [] },
    ],
    { nowMs: NOW, openCodeql: [{ number: 729, rule: 'js/incomplete-url-substring-sanitization', severity: 'high', path: 'tests/a.test.js', line: 10 }] },
  );
  assert.equal(report.totalOpenPrs, 2);
  assert.equal(report.openCodeqlCount, 1);
  assert.equal(report.counts.MERGE_READY, 1);
  assert.equal(report.counts.HUNG_CI_RESCUE, 1);
  const md = formatMarkdown(report);
  assert.match(md, /OpenPRs=2 \| OpenCodeQL=1/);
  assert.match(md, /#10 \| MERGE_READY/);
  assert.match(md, /#11 \| HUNG_CI_RESCUE/);
});
