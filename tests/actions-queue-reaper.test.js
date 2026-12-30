'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findSupersededMainRuns, classifyReadyPrs, escapeMdCell, formatMarkdown } = require('../scripts/actions-queue-reaper');

test('findSupersededMainRuns flags only active runs older than main tip and fails closed without tip', () => {
  const runs = [
    { databaseId: 1, headSha: 'aaa111', status: 'in_progress', workflowName: 'CI' },
    { databaseId: 2, headSha: 'bbb222', status: 'queued', workflowName: 'CI' },
    { databaseId: 3, headSha: 'ccc333', status: 'completed', workflowName: 'CI' },
    { databaseId: 4, headSha: 'tip999', status: 'in_progress', workflowName: 'CI' },
  ];
  assert.deepEqual(findSupersededMainRuns(runs, ''), []);
  const res = findSupersededMainRuns(runs, 'tip999');
  assert.deepEqual(res.map((r) => r.id), [1, 2]);
});

test('classifyReadyPrs separates Entire-only green PRs, thread-only blockers, and conflicting ready PRs', () => {
  const base = {
    isDraft: false,
    labels: [],
    truncated: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'UNSTABLE',
    reviewDecision: '',
    failed: [],
    pending: [],
    passed: ['CI full suite'],
    unresolvedThreads: 0,
  };
  const out = classifyReadyPrs([
    { ...base, number: 101, branch: 'b1', title: 'green waiting on entire', pending: [{ name: 'Entire Gates' }] },
    { ...base, number: 102, branch: 'b2', title: 'still running shard', pending: [{ name: 'CI test shard 2' }] },
    { ...base, number: 103, branch: 'b3', title: 'needs thread fixes', unresolvedThreads: 3 },
    { ...base, number: 104, branch: 'b4', title: 'dirty branch', mergeable: 'CONFLICTING' },
    { ...base, number: 105, branch: 'b5', title: 'draft skipped', isDraft: true },
    { ...base, number: 106, branch: 'b6', title: 'held skipped', labels: ['do-not-merge'] },
    { ...base, number: 107, branch: 'b7', title: 'review blocked', reviewDecision: 'REVIEW_REQUIRED' },
  ]);
  assert.deepEqual(out.readyWaitingOnEntire.map((p) => p.number), [101]);
  assert.deepEqual(out.threadOnlyBlockers.map((p) => p.number), [103]);
  assert.deepEqual(out.conflictingReady.map((p) => p.number), [104]);
});

test('escapeMdCell and formatMarkdown escape backslashes before pipes', () => {
  assert.equal(escapeMdCell('fix: a\\|b\nc'), 'fix: a\\\\\\|b c');
  const md = formatMarkdown({
    checkedAt: '2026-12-30T16:00:00Z',
    mainTipSha: 'abcdef123456',
    supersededRuns: [{ id: 9, sha: '111222333', status: 'queued', cancelled: false }],
    readyWaitingOnEntire: [{ number: 50, branch: 'feat/x', title: 'a\\|b' }],
    threadOnlyBlockers: [{ number: 51, branch: 'feat/y', unresolvedThreads: 2, title: 'c|d' }],
    conflictingReady: [],
  });
  assert.match(md, /a\\\\\\\|b/);
  assert.match(md, /c\\\|d/);
});
