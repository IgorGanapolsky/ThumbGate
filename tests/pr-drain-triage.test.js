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

test('normalizePr preserves cancelled checks and pending legacy status contexts while preferring latest rerun', () => {
  const cancelledPr = normalizePr({
    number: 20,
    title: 'cancelled check',
    isDraft: false,
    headRefName: 'b',
    baseRefName: 'main',
    updatedAt: '2026-12-29T15:50:00Z',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'UNSTABLE',
    reviewDecision: '',
    labels: { nodes: [] },
    reviewThreads: { nodes: [] },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: {
            contexts: {
              nodes: [
                { name: 'CI full suite', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-29T15:40:00Z' },
                { name: 'policy', status: 'COMPLETED', conclusion: 'CANCELLED', completedAt: '2026-12-29T15:41:00Z' },
                { context: 'security/snyk', state: 'PENDING', createdAt: '2026-12-29T15:45:00Z' },
              ],
            },
          },
        },
      }],
    },
  });
  assert.deepEqual(cancelledPr.failed, ['policy:CANCELLED']);
  assert.equal(cancelledPr.pending.length, 1);
  assert.equal(classifyPr(cancelledPr, NOW).bucket, 'NEEDS_FIX');

  const queuedRerunPr = normalizePr({
    number: 21,
    title: 'queued rerun',
    isDraft: false,
    headRefName: 'b2',
    baseRefName: 'main',
    updatedAt: '2026-12-29T15:50:00Z',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: '',
    labels: { nodes: [] },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false },
              nodes: [
                { databaseId: 100, name: 'CI full suite', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-29T15:40:00Z' },
                { databaseId: 101, name: 'CI full suite', status: 'QUEUED', conclusion: null, startedAt: null, completedAt: null },
              ],
            },
          },
        },
      }],
    },
  });
  assert.equal(classifyPr(queuedRerunPr, NOW).bucket, 'CI_RUNNING');

  const truncatedPr = normalizePr({
    number: 22,
    title: 'many threads',
    isDraft: false,
    headRefName: 'b3',
    baseRefName: 'main',
    updatedAt: '2026-12-29T15:50:00Z',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: '',
    labels: { nodes: [] },
    reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false },
              nodes: [{ databaseId: 200, name: 'CI full suite', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-29T15:40:00Z' }],
            },
          },
        },
      }],
    },
  });
  assert.equal(classifyPr(truncatedPr, NOW).bucket, 'NEEDS_CHECK');
});

test('triagePrs reports unavailable CodeQL explicitly instead of zero alerts', () => {
  const report = triagePrs(
    [{ number: 10, title: 'ready fix', isDraft: false, branch: 'b1', base: 'main', updatedAt: '2026-12-29T15:00:00Z', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '', labels: [], unresolvedThreads: 0, failed: [], pending: [], passed: ['CI full suite'] }],
    { nowMs: NOW, codeqlStatus: 'unavailable', codeqlError: 'HTTP 403' },
  );
  assert.equal(report.codeqlStatus, 'unavailable');
  assert.equal(report.openCodeqlCount, null);
  const md = formatMarkdown(report);
  assert.match(md, /OpenCodeQL=UNAVAILABLE \(HTTP 403\)/);
  assert.doesNotMatch(md, /OpenCodeQL=0/);
});
