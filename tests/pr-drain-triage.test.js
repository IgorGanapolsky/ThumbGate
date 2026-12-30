'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePr, classifyPr, triagePrs, formatMarkdown } = require('../scripts/pr-drain-triage');

const NOW = Date.parse('2026-12-29T16:00:00Z');

test('classifyPr routes merge-ready, idle green drafts, hung CI, stale conflicts, review blocks, and holds accurately', () => {
  const base = {
    title: 'fix: sample',
    isDraft: false,
    branch: 'fix/sample',
    base: 'main',
    updatedAt: '2026-12-29T15:30:00Z',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: '',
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
  assert.equal(classifyPr({ ...base, number: 6, title: 'HOLD: wait for deploy' }, NOW).bucket, 'HELD');
  assert.equal(classifyPr({ ...base, number: 7, title: 'HOLD - wait for deploy' }, NOW).bucket, 'HELD');
  assert.equal(classifyPr({ ...base, number: 8, unresolvedThreads: 2 }, NOW).bucket, 'NEEDS_FIX');
  assert.equal(classifyPr({ ...base, number: 9, reviewDecision: 'REVIEW_REQUIRED' }, NOW).bucket, 'REVIEW_BLOCKED');
  assert.equal(classifyPr({ ...base, number: 10, mergeStateStatus: 'BLOCKED' }, NOW).bucket, 'REVIEW_BLOCKED');
  assert.equal(classifyPr({ ...base, number: 11, pending: [{ name: 'Entire Gates', startedAt: '2026-12-29T15:55:00Z' }] }, NOW).bucket, 'CI_RUNNING');
  assert.equal(classifyPr({ ...base, number: 12, isDraft: true, updatedAt: '2026-12-29T12:00:00Z', pending: [{ name: 'Entire Gates', startedAt: '2026-12-29T15:55:00Z' }] }, NOW).bucket, 'GREEN_IDLE_DRAFT');
});

function mkRawPr(number, contexts, extras = {}) {
  return {
    number,
    title: extras.title || `pr ${number}`,
    isDraft: false,
    headRefName: `b${number}`,
    baseRefName: 'main',
    updatedAt: '2026-12-29T15:50:00Z',
    mergeable: 'MERGEABLE',
    mergeStateStatus: extras.mergeStateStatus || 'CLEAN',
    reviewDecision: '',
    labels: extras.labels || { pageInfo: { hasNextPage: false }, nodes: [] },
    reviewThreads: extras.reviewThreads || { pageInfo: { hasNextPage: false }, nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: contexts } } } }] },
  };
}

test('normalizePr preserves cancelled checks, multi-origin contexts, and label truncation', () => {
  const cancelledPr = normalizePr(mkRawPr(20, [
    { name: 'CI full suite', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-29T15:40:00Z' },
    { name: 'policy', status: 'COMPLETED', conclusion: 'CANCELLED', completedAt: '2026-12-29T15:41:00Z' },
    { context: 'security/snyk', state: 'PENDING', createdAt: '2026-12-29T15:45:00Z' },
  ], { mergeStateStatus: 'UNSTABLE' }));
  assert.deepEqual(cancelledPr.failed, ['policy:CANCELLED']);
  assert.equal(cancelledPr.pending.length, 1);
  assert.equal(classifyPr(cancelledPr, NOW).bucket, 'NEEDS_FIX');

  const queuedRerunPr = normalizePr(mkRawPr(21, [
    { databaseId: 100, name: 'CI full suite', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-29T15:40:00Z' },
    { databaseId: 101, name: 'CI full suite', status: 'QUEUED', conclusion: null, startedAt: null, completedAt: null },
  ]));
  assert.equal(classifyPr(queuedRerunPr, NOW).bucket, 'CI_RUNNING');

  const truncatedPr = normalizePr(mkRawPr(22, [
    { databaseId: 200, name: 'CI full suite', status: 'IN_PROGRESS', conclusion: null, startedAt: '2026-12-29T14:00:00Z' },
  ], { labels: { pageInfo: { hasNextPage: true }, nodes: [] } }));
  assert.equal(classifyPr(truncatedPr, NOW).bucket, 'NEEDS_CHECK');

  const multiOriginPr = normalizePr(mkRawPr(23, [
    { databaseId: 301, name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-12-29T15:40:00Z', checkSuite: { app: { slug: 'github-actions' }, workflowRun: { workflow: { name: 'CI' } } } },
    { databaseId: 302, name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-29T15:41:00Z', checkSuite: { app: { slug: 'github-actions' }, workflowRun: { workflow: { name: 'Other' } } } },
    { context: 'test', state: 'FAILURE', createdAt: '2026-12-29T15:42:00Z' },
    { context: 'security/snyk', state: 'PENDING', createdAt: '2026-12-29T13:00:00Z' },
  ], { mergeStateStatus: 'UNSTABLE' }));
  assert.deepEqual(multiOriginPr.failed, ['test:FAILURE', 'test:FAILURE']);
  assert.equal(classifyPr(multiOriginPr, NOW).bucket, 'NEEDS_FIX');
});

test('triagePrs reports unavailable CodeQL explicitly and escapes Markdown backslashes and pipes', () => {
  const report = triagePrs(
    [{ number: 10, title: 'fix: a\\|b', isDraft: false, branch: 'b1', base: 'main', updatedAt: '2026-12-29T15:00:00Z', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '', labels: [], unresolvedThreads: 0, failed: [], pending: [{ name: 'job | 1', startedAt: '2026-12-29T14:00:00Z', isCheckRun: true }], passed: ['CI full suite'] }],
    { nowMs: NOW, codeqlStatus: 'unavailable', codeqlError: 'HTTP 403' },
  );
  assert.equal(report.codeqlStatus, 'unavailable');
  assert.equal(report.openCodeqlCount, null);
  const md = formatMarkdown(report);
  assert.match(md, /OpenCodeQL=UNAVAILABLE \(HTTP 403\)/);
  assert.doesNotMatch(md, /OpenCodeQL=0/);
  assert.match(md, /job \\\| 1/);
  assert.match(md, /fix: a\\\\\\\|b/);
});
