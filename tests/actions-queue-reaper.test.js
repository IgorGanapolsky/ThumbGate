'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  findSupersededMainRuns,
  classifyReadyPrs,
  escapeMdCell,
  formatMarkdown,
  main,
} = require('../scripts/actions-queue-reaper');

test('findSupersededMainRuns flags only active strict ancestors of main tip and fails closed without tip', () => {
  const runs = [
    { databaseId: 1, headSha: 'aaa111', status: 'in_progress', workflowName: 'CI' },
    { databaseId: 2, headSha: 'bbb222', status: 'queued', workflowName: 'CI' },
    { databaseId: 3, headSha: 'ccc333', status: 'completed', workflowName: 'CI' },
    { databaseId: 4, headSha: 'tip999', status: 'in_progress', workflowName: 'CI' },
    { databaseId: 5, headSha: 'newer888', status: 'in_progress', workflowName: 'CI' },
  ];
  assert.deepEqual(findSupersededMainRuns(runs, ''), []);
  const res = findSupersededMainRuns(runs, 'tip999', {
    isAncestor: (sha) => sha === 'aaa111' || sha === 'bbb222',
  });
  assert.deepEqual(res.map((r) => r.id), [1, 2]);
});

test('classifyReadyPrs requires green CI and no review blockers before assigning threadOnlyBlockers', () => {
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
    { ...base, number: 108, branch: 'b8', title: 'threads + running shard', unresolvedThreads: 1, passed: [], pending: [{ name: 'CI test shard 1' }] },
    { ...base, number: 109, branch: 'b9', title: 'threads + changes requested', unresolvedThreads: 1, reviewDecision: 'CHANGES_REQUESTED' },
  ]);
  assert.deepEqual(out.readyWaitingOnEntire.map((p) => p.number), [101]);
  assert.deepEqual(out.threadOnlyBlockers.map((p) => p.number), [103]);
  assert.deepEqual(out.conflictingReady.map((p) => p.number), [104]);
});

test('escapeMdCell and formatMarkdown render conflicting PRs, cancel errors, and escaped pipes', () => {
  assert.equal(escapeMdCell('fix: a\\|b\nc'), 'fix: a\\\\\\|b c');
  const md = formatMarkdown({
    checkedAt: '2026-12-30T16:00:00Z',
    mainTipSha: 'abcdef123456',
    supersededRuns: [
      { id: 9, sha: '111222333', status: 'queued', cancelled: false },
      { id: 10, sha: '444555666', status: 'in_progress', cancelled: false, error: 'HTTP 403 forbidden' },
    ],
    readyWaitingOnEntire: [{ number: 50, branch: 'feat/x', title: 'a\\|b' }],
    threadOnlyBlockers: [{ number: 51, branch: 'feat/y', unresolvedThreads: 2, title: 'c|d' }],
    conflictingReady: [{ number: 52, branch: 'feat/conflict', unresolvedThreads: 1, title: 'needs rebase' }],
  });
  assert.match(md, /a\\\\\\\|b/);
  assert.match(md, /c\\\|d/);
  assert.match(md, /error: HTTP 403 forbidden/);
  assert.match(md, /### Conflicting ready PRs/);
  assert.match(md, /#52 \| 1 \| feat\/conflict/);
});

test('main fetches active paginated runs before main tip, verifies ancestry, continues past cancel failures, and returns nonzero on error', () => {
  const calls = [];
  const cancelledIds = [];
  let output = '';
  const fakeExec = (cmd, args) => {
    calls.push(args.join(' '));
    const joined = args.join(' ');
    if (joined.includes('workflows/ci.yml/runs?branch=main&status=in_progress')) {
      return JSON.stringify([
        { workflow_runs: [{ id: 1001, head_sha: 'old_sha_1', status: 'in_progress', name: 'CI' }] },
        { workflow_runs: [
          { id: 1002, head_sha: 'old_sha_2', status: 'in_progress', name: 'CI' },
          { id: 1003, head_sha: 'new_tip_sha', status: 'in_progress', name: 'CI' },
        ] },
      ]);
    }
    if (joined.includes('workflows/ci.yml/runs?branch=main&status=')) {
      return JSON.stringify([{ workflow_runs: [] }]);
    }
    if (joined.includes('git/ref/heads/main')) {
      return 'new_tip_sha\n';
    }
    if (joined.includes('compare/old_sha_1...new_tip_sha') || joined.includes('compare/old_sha_2...new_tip_sha')) {
      return 'ahead\n';
    }
    if (joined.includes('compare/')) {
      return 'behind\n';
    }
    if (joined.includes('graphql')) {
      return JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } });
    }
    if (args[0] === 'run' && args[1] === 'cancel') {
      if (args[2] === '1001') {
        const err = new Error('HTTP 403');
        err.stderr = 'HTTP 403 Forbidden';
        throw err;
      }
      cancelledIds.push(args[2]);
      return '';
    }
    throw new Error(`unexpected gh call: ${joined}`);
  };

  const exitCode = main(['--apply'], {
    exec: fakeExec,
    stdout: { write: (chunk) => { output += chunk; } },
  });

  const firstRunsIdx = calls.findIndex((c) => c.includes('workflows/ci.yml/runs'));
  const refIdx = calls.findIndex((c) => c.includes('git/ref/heads/main'));
  assert.ok(firstRunsIdx >= 0 && refIdx > firstRunsIdx, 'active runs must be listed before reading main tip');
  assert.deepEqual(cancelledIds, ['1002']);
  assert.equal(exitCode, 1);
  assert.match(output, /1001 .*error: HTTP 403 Forbidden/);
  assert.match(output, /1002 .*cancelled/);
  assert.doesNotMatch(output, /1003/);
});
