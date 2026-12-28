#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  assertSafeGhArgs,
  buildGhEnv,
  getPrChecks,
  getPrStatus,
  isOpenPr,
  loadManagedPrs,
  managePrs,
  normalizePrNumber,
  resolveBlockers,
  resolveGhBinary,
  performMerge,
  summarizeChecks,
  waitForMergeCommit,
  inspectRepositoryRulesets,
} = require('../scripts/pr-manager');

function createRunner(results) {
  const queue = [...results];
  return (args) => {
    if (queue.length === 0) {
      throw new Error(`Unexpected GH CLI call: ${args.join(' ')}`);
    }

    return queue.shift();
  };
}

test('PR Manager - Diagnoses Ready state', async (t) => {
  const mockPr = {
    number: 123,
    title: 'Test PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    statusCheckRollup: [{ name: 'CI', conclusion: 'SUCCESS' }]
  };

  const runner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify([{ bucket: 'pass', name: 'CI', state: 'SUCCESS' }]),
      stderr: ''
    }
  ]);

  const result = await resolveBlockers(mockPr, runner);
  assert.equal(result.status, 'ready', 'PR with CLEAN/MERGEABLE state should be ready');
});

test('PR Manager - Detects Draft', async () => {
  const mockPr = {
    number: 124,
    isDraft: true
  };

  const result = await resolveBlockers(mockPr);
  assert.equal(result.status, 'skipped', 'Draft PRs should be skipped');
  assert.equal(result.reason, 'draft');
});

test('PR Manager - Detects CI Failure', async () => {
  const mockPr = {
    number: 125,
    title: 'Failing CI PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    isDraft: false,
    statusCheckRollup: [
      { name: 'CI/test', conclusion: 'FAILURE' }
    ]
  };

  const runner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify([{ bucket: 'fail', name: 'CI/test', state: 'FAILURE' }]),
      stderr: ''
    }
  ]);

  const result = await resolveBlockers(mockPr, runner);
  assert.equal(result.status, 'blocked', 'Failing CI should block the PR');
  assert.equal(result.reason, 'ci_failure');
  assert.deepEqual(result.checks, ['CI/test']);
});

test('PR Manager - Blocks non-required quality failures returned by gh pr checks', async () => {
  const mockPr = {
    number: 650,
    title: 'Non-required quality failure PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    statusCheckRollup: [
      { name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }
    ]
  };
  const runner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify([
        { bucket: 'pass', name: 'test', state: 'SUCCESS' },
        { bucket: 'fail', name: 'Dependency Review', state: 'FAILURE' }
      ]),
      stderr: ''
    }
  ]);

  const result = await resolveBlockers(mockPr, runner);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'ci_failure');
  assert.equal(result.checkSource, 'gh pr checks');
  assert.deepEqual(result.checks, ['Dependency Review']);
});

test('PR Manager - Detects Pending Checks', async () => {
  const mockPr = {
    number: 127,
    title: 'Pending CI PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    statusCheckRollup: [
      { name: 'CI/test', status: 'IN_PROGRESS', conclusion: null }
    ]
  };

  const runner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify([{ bucket: 'pending', name: 'CI/test', state: 'PENDING' }]),
      stderr: ''
    }
  ]);

  const result = await resolveBlockers(mockPr, runner);
  assert.equal(result.status, 'blocked', 'Pending CI should block the PR');
  assert.equal(result.reason, 'ci_pending');
  assert.deepEqual(result.checks, ['CI/test']);
});

test('PR Manager - Detects Conflicts', async () => {
  const mockPr = {
    number: 126,
    title: 'Conflicting PR',
    mergeable: 'CONFLICTING',
    mergeStateStatus: 'DIRTY',
    isDraft: false
  };

  const result = await resolveBlockers(mockPr);
  assert.equal(result.status, 'blocked', 'Dirty state should be blocked');
  assert.equal(result.reason, 'conflicts');
});

test('PR Manager - Detects Required Review', async () => {
  const mockPr = {
    number: 128,
    title: 'Awaiting review PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    isDraft: false,
    reviewDecision: 'REVIEW_REQUIRED',
    statusCheckRollup: [
      { name: 'CI/test', status: 'COMPLETED', conclusion: 'SUCCESS' }
    ]
  };

  const runner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify([{ bucket: 'pass', name: 'CI/test', state: 'SUCCESS' }]),
      stderr: ''
    }
  ]);

  const result = await resolveBlockers(mockPr, runner);
  assert.equal(result.status, 'blocked', 'Required review should block the PR');
  assert.equal(result.reason, 'review_required');
});

test('PR Manager - getPrStatus returns null when current branch has no PR', () => {
  const runner = createRunner([
    {
      status: 1,
      stdout: '',
      stderr: 'no pull requests found for branch "codex/tech-debt-audit-20260320"\n'
    }
  ]);

  assert.equal(getPrStatus('', runner), null);
});

test('PR Manager - getPrStatus returns null when checkout is detached', () => {
  const runner = createRunner([
    {
      status: 1,
      stdout: '',
      stderr: 'could not determine current branch: failed to run git: not on any branch\n'
    }
  ]);

  assert.equal(getPrStatus('', runner), null);
});

test('PR Manager - normalizePrNumber rejects unsafe values', () => {
  assert.equal(normalizePrNumber('123'), '123');
  assert.throws(() => normalizePrNumber('../665', { allowEmpty: false }), /Unsafe PR number/);
});

test('PR Manager - assertSafeGhArgs rejects control characters', () => {
  assert.deepEqual(assertSafeGhArgs(['pr', 'view', '665']), ['pr', 'view', '665']);
  assert.deepEqual(assertSafeGhArgs(['api', 'query=\n  mutation { viewer { login } }\n']), ['api', 'query=\n  mutation { viewer { login } }\n']);
  assert.throws(() => assertSafeGhArgs([`pr${String.fromCharCode(0)}view`]), /Unsafe GH CLI arg/);
});

test('PR Manager - getPrChecks rejects invalid PR numbers before invoking GH CLI', () => {
  assert.throws(() => getPrChecks('665\nboom'), /Unsafe PR number/);
});

test('PR Manager - resolveGhBinary uses only fixed executable locations', () => {
  const calls = [];
  const accessSync = (candidate, mode) => {
    calls.push([candidate, mode]);
    if (candidate !== '/usr/local/bin/gh') {
      throw new Error('missing');
    }
  };

  const result = resolveGhBinary({ accessSync });
  assert.equal(result, '/usr/local/bin/gh');
  assert.equal(calls[0][0], '/usr/bin/gh');
  assert.equal(calls[1][0], '/usr/local/bin/gh');
});

test('PR Manager - buildGhEnv promotes GH_PAT into GH_TOKEN when needed', () => {
  const env = buildGhEnv({ PATH: '/usr/bin', GH_PAT: 'pat-token' });
  assert.equal(env.GH_TOKEN, 'pat-token');
  assert.equal(env.PATH, '/usr/bin');
});

test('PR Manager - buildGhEnv preserves explicit GH_TOKEN', () => {
  const env = buildGhEnv({ GH_PAT: 'pat-token', GH_TOKEN: 'preferred-token' });
  assert.equal(env.GH_TOKEN, 'preferred-token');
});

test('PR Manager - loadManagedPrs falls back to open PR list when branch has no PR', () => {
  const mockPr = {
    number: 281,
    title: 'Merged-ready PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    statusCheckRollup: []
  };
  const runner = createRunner([
    {
      status: 1,
      stdout: '',
      stderr: 'no pull requests found for branch "codex/tech-debt-audit-20260320"\n'
    },
    {
      status: 0,
      stdout: JSON.stringify([mockPr]),
      stderr: ''
    }
  ]);

  assert.deepEqual(loadManagedPrs('', runner), [mockPr]);
});

test('PR Manager - loadManagedPrs falls back to open PR list when checkout is detached', () => {
  const mockPr = {
    number: 281,
    title: 'Merged-ready PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    statusCheckRollup: []
  };
  const runner = createRunner([
    {
      status: 1,
      stdout: '',
      stderr: 'could not determine current branch: failed to run git: not on any branch\n'
    },
    {
      status: 0,
      stdout: JSON.stringify([mockPr]),
      stderr: ''
    }
  ]);

  assert.deepEqual(loadManagedPrs('', runner), [mockPr]);
});

test('PR Manager - isOpenPr returns false for merged PR state', () => {
  assert.equal(isOpenPr({ state: 'MERGED' }), false);
  assert.equal(isOpenPr({ state: 'OPEN' }), true);
});

test('PR Manager - loadManagedPrs falls back to open PR list when current branch PR is already merged', () => {
  const openPr = {
    number: 398,
    state: 'OPEN',
    title: 'Repo open PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    statusCheckRollup: []
  };
  const runner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify({
        number: 401,
        state: 'MERGED',
        title: 'Merged current-branch PR',
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'UNKNOWN',
        isDraft: false,
        statusCheckRollup: []
      }),
      stderr: ''
    },
    {
      status: 0,
      stdout: JSON.stringify([openPr]),
      stderr: ''
    }
  ]);

  assert.deepEqual(loadManagedPrs('', runner), [openPr]);
});

test('PR Manager - managePrs returns noop when there are no open PRs', async () => {
  const runner = createRunner([
    {
      status: 1,
      stdout: '',
      stderr: 'no pull requests found for branch "codex/tech-debt-audit-20260320"\n'
    },
    {
      status: 0,
      stdout: '[]',
      stderr: ''
    }
  ]);

  const result = await managePrs('', runner, { waitForMerge: false });
  assert.equal(result.status, 'noop');
  assert.deepEqual(result.prs, []);
});

test('PR Manager - managePrs returns noop when an explicit PR number is already merged', async () => {
  const runner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify({
        number: 1009,
        state: 'MERGED',
        title: 'Merged release PR',
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'UNKNOWN',
        isDraft: false,
        statusCheckRollup: []
      }),
      stderr: ''
    }
  ]);

  const result = await managePrs('1009', runner, { waitForMerge: false });
  assert.equal(result.status, 'noop');
  assert.deepEqual(result.prs, []);
});

test('PR Manager - managePrs merges ready open PRs discovered from the repo list', async () => {
  const mockPr = {
    number: 282,
    title: 'Repo-wide ready PR',
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    statusCheckRollup: [{ name: 'CI', conclusion: 'SUCCESS' }]
  };
  const runner = createRunner([
    {
      status: 1,
      stdout: '',
      stderr: 'no pull requests found for branch "codex/tech-debt-audit-20260320"\n'
    },
    {
      status: 0,
      stdout: JSON.stringify([mockPr]),
      stderr: ''
    },
    {
      status: 0,
      stdout: JSON.stringify([{ bucket: 'pass', name: 'CI', state: 'SUCCESS' }]),
      stderr: ''
    },
    {
      status: 0,
      stdout: 'commented',
      stderr: ''
    }
  ]);

  const result = await managePrs('', runner, { waitForMerge: false });
  assert.equal(result.status, 'ok');
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].number, 282);
  assert.equal(result.prs[0].outcome.status, 'ready');
  assert.equal(result.prs[0].outcome.mergeRequested, true);
  assert.equal(result.prs[0].outcome.mergeMode, 'queued');
  assert.equal(result.prs[0].outcome.mergeCommit, undefined);
});

test('PR Manager - managePrs leaves pending-check PRs unmerged', async () => {
  const mockPr = {
    number: 283,
    title: 'Repo-wide pending PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    statusCheckRollup: [{ name: 'CI', status: 'IN_PROGRESS', conclusion: null }]
  };
  const runner = createRunner([
    {
      status: 1,
      stdout: '',
      stderr: 'no pull requests found for branch "codex/tech-debt-audit-20260320"\n'
    },
    {
      status: 0,
      stdout: JSON.stringify([mockPr]),
      stderr: ''
    },
    {
      status: 0,
      stdout: JSON.stringify([{ bucket: 'pending', name: 'CI', state: 'PENDING' }]),
      stderr: ''
    }
  ]);

  const result = await managePrs('', runner);
  assert.equal(result.status, 'ok');
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].number, 283);
  assert.equal(result.prs[0].outcome.status, 'blocked');
  assert.equal(result.prs[0].outcome.reason, 'ci_pending');
});

test('PR Manager - performMerge never uses admin bypass', () => {
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    return { status: 0, stdout: 'queued', stderr: '' };
  };

  const result = performMerge(321, runner, { waitForMerge: false });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0], ['pr', 'merge', '321', '--squash', '--delete-branch']);
  assert.ok(!calls[0].includes('--admin'));
  assert.ok(!calls[0].includes('--auto'));
});

test('PR Manager - performMerge requests /trunk merge for main-base PRs', () => {
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    return { status: 0, stdout: 'commented', stderr: '' };
  };

  const result = performMerge({ number: 654, baseRefName: 'main' }, runner, { waitForMerge: false });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'queued');
  assert.deepEqual(calls[0], ['pr', 'comment', '654', '--body', '/trunk merge']);
});

test('PR Manager - resolveBlockers falls back to statusCheckRollup when gh pr checks fails', async () => {
  const mockPr = {
    number: 777,
    title: 'Fallback CI PR',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    isDraft: false,
    statusCheckRollup: [
      { name: 'CI/test', status: 'COMPLETED', conclusion: 'FAILURE' }
    ]
  };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (value) => warnings.push(value);

  try {
    const runner = createRunner([
      {
        status: 1,
        stdout: '',
        stderr: 'gh pr checks failed'
      }
    ]);
    const result = await resolveBlockers(mockPr, runner);
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'ci_failure');
    assert.equal(result.checkSource, 'statusCheckRollup');
    assert.deepEqual(result.checks, ['CI/test']);
  } finally {
    console.warn = originalWarn;
  }

  assert.match(warnings.join('\n'), /Falling back to statusCheckRollup/);
});

test('PR Manager - waitForMergeCommit reports closed PRs without merge commits', () => {
  const runner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify({
        number: 778,
        state: 'CLOSED',
        title: 'Closed PR',
        mergeCommit: null
      }),
      stderr: ''
    }
  ]);

  const result = waitForMergeCommit('778', runner, { timeoutMs: 0, intervalMs: 0 });
  assert.equal(result.finalized, true);
  assert.equal(result.merged, false);
  assert.equal(result.reason, 'closed_without_merge');
});

test('PR Manager - waitForMergeCommit polls again when the interval fits the timeout', () => {
  const originalNow = Date.now;
  const nowValues = [1000, 1000, 1001];
  Date.now = () => nowValues.shift() || 1001;

  try {
    const runner = createRunner([
      {
        status: 0,
        stdout: JSON.stringify({
          number: 779,
          state: 'OPEN',
          title: 'Queued PR',
          mergeCommit: null
        }),
        stderr: ''
      },
      {
        status: 0,
        stdout: JSON.stringify({
          number: 779,
          state: 'CLOSED',
          title: 'Closed PR',
          mergeCommit: null
        }),
        stderr: ''
      }
    ]);

    const result = waitForMergeCommit('779', runner, { timeoutMs: 5, intervalMs: 1 });
    assert.equal(result.finalized, true);
    assert.equal(result.merged, false);
    assert.equal(result.reason, 'closed_without_merge');
  } finally {
    Date.now = originalNow;
  }
});

test('PR Manager - waitForMergeCommit stops before sleeping past the timeout', () => {
  const originalNow = Date.now;
  const nowValues = [2000, 2000];
  Date.now = () => nowValues.shift() || 2000;

  try {
    const runner = createRunner([
      {
        status: 0,
        stdout: JSON.stringify({
          number: 780,
          state: 'OPEN',
          title: 'Still queued PR',
          mergeCommit: null
        }),
        stderr: ''
      }
    ]);

    const result = waitForMergeCommit('780', runner, { timeoutMs: 1, intervalMs: 2 });
    assert.equal(result.finalized, false);
    assert.equal(result.merged, false);
    assert.equal(result.reason, 'merge_commit_pending');
  } finally {
    Date.now = originalNow;
  }
});

test('PR Manager - managePrs reports the landed merge commit instead of the PR head SHA', async () => {
  const runner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify({
        number: 644,
        state: 'OPEN',
        title: 'Merge integrity hardening',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        headRefOid: 'c5c695c5cb0065cd42f8d86e9f6686df7407ea09',
        isDraft: false,
        statusCheckRollup: []
      }),
      stderr: ''
    },
    {
      status: 0,
      stdout: JSON.stringify([
        { bucket: 'pass', name: 'test', state: 'SUCCESS' }
      ]),
      stderr: ''
    },
    {
      status: 0,
      stdout: 'merged',
      stderr: ''
    },
    {
      status: 0,
      stdout: JSON.stringify({
        number: 644,
        state: 'MERGED',
        title: 'Merge integrity hardening',
        headRefOid: 'c5c695c5cb0065cd42f8d86e9f6686df7407ea09',
        mergeCommit: { oid: 'fd1aa82164c5a00c374493abea60a46d4f5446db' },
        mergedAt: '2026-04-08T22:50:17Z',
        mergedBy: { login: 'app/trunk-io' }
      }),
      stderr: ''
    }
  ]);

  const result = await managePrs('644', runner, { timeoutMs: 0, intervalMs: 0 });
  const outcome = result.prs[0].outcome;
  assert.equal(outcome.mergeRequested, true);
  assert.equal(outcome.mergeFinalized, true);
  assert.equal(outcome.mergeCommit, 'fd1aa82164c5a00c374493abea60a46d4f5446db');
  assert.notEqual(outcome.mergeCommit, 'c5c695c5cb0065cd42f8d86e9f6686df7407ea09');
});

// The queue's own pre-submission check must not gate queue submission.

test('summarizeChecks ignores the merge queue\'s own pending check', () => {
  const { pending, failing } = summarizeChecks([
    { name: 'test', bucket: 'pass' },
    { name: 'CodeQL', bucket: 'pass' },
    { name: 'Trunk Merge Queue (main)', bucket: 'pending' },
  ]);
  assert.deepEqual(pending, [], 'the merge queue must not block its own submission');
  assert.deepEqual(failing, []);
});

test('summarizeChecks ignores a FAILING merge-queue check too (mergeStateStatus owns that)', () => {
  const { pending, failing } = summarizeChecks([
    { name: 'test', bucket: 'pass' },
    { name: 'Trunk Merge Queue (main)', bucket: 'fail' },
  ]);
  assert.deepEqual(failing, [], 'a stale queue failure must not permanently wedge the PR');
  assert.deepEqual(pending, []);
});

test('a genuinely pending quality check STILL blocks — the fix must not be a blanket bypass', () => {
  const { pending } = summarizeChecks([
    { name: 'test', bucket: 'pending' },
    { name: 'Trunk Merge Queue (main)', bucket: 'pending' },
  ]);
  assert.deepEqual(pending, ['test'], 'real pending checks must still block the merge');
});

test('a genuinely failing quality check STILL blocks', () => {
  const { failing } = summarizeChecks([
    { name: 'Dependency Review', bucket: 'fail' },
    { name: 'SonarCloud Code Analysis', bucket: 'fail' },
    { name: 'Trunk Merge Queue (main)', bucket: 'pending' },
  ]);
  assert.deepEqual(failing, ['Dependency Review']);
});


test('summarizeChecks ignores Vercel failures (not a required status context)', () => {
  const { pending, failing } = summarizeChecks([
    { name: 'test', bucket: 'pass' },
    { name: 'CodeQL', bucket: 'pass' },
    { name: 'Vercel', bucket: 'fail' },
    { name: 'Vercel Preview Comments', bucket: 'fail' },
  ]);
  assert.deepEqual(failing, []);
  assert.deepEqual(pending, []);
});

test('summarizeChecks ignores Entire Gates (not a required status context)', () => {
  const { pending, failing } = summarizeChecks([
    { name: 'test', bucket: 'pass' },
    { name: 'CodeQL', bucket: 'pass' },
    { name: 'Entire Gates', bucket: 'pending' },
    { name: 'Entire Gates', bucket: 'fail' },
  ]);
  assert.deepEqual(pending, [], 'a non-required Entire check must not stall Trunk');
  assert.deepEqual(failing, []);
});

test('a lookalike queue check remains a blocker', () => {
  const { pending, failing } = summarizeChecks([
    { name: 'Trunk Merge Queue (main) Security Scan', bucket: 'pending' },
    { name: 'Trunk Merge Queue (develop)', bucket: 'fail' },
  ]);
  assert.deepEqual(pending, ['Trunk Merge Queue (main) Security Scan']);
  assert.deepEqual(failing, ['Trunk Merge Queue (develop)']);
});

test('resolveBlockers treats UNSTABLE-with-all-checks-green as ready to queue', async () => {
  const pr = {
    number: 2766,
    title: 'chore(deps-dev): bump @types/node',
    mergeStateStatus: 'UNSTABLE',
    mergeable: 'MERGEABLE',
    statusCheckRollup: [
      { name: 'test', bucket: 'pass' },
      { name: 'CodeQL', bucket: 'pass' },
      { name: 'Trunk Merge Queue (main)', bucket: 'pending' },
    ],
  };
  // getPrChecks would shell out; force the statusCheckRollup fallback by throwing.
  const runner = () => { throw new Error('no gh in tests'); };
  const outcome = await resolveBlockers(pr, runner);
  assert.equal(outcome.status, 'ready', 'must queue when only the merge queue is outstanding');
});

test('resolveBlockers treats BLOCKED-with-only-self-referential-pending as ready to queue', async () => {
  const pr = {
    number: 2766,
    title: 'feat: example',
    mergeStateStatus: 'BLOCKED',
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    statusCheckRollup: [
      { name: 'test', bucket: 'pass' },
      { name: 'CodeQL', bucket: 'pass' },
      { name: 'Trunk Merge Queue (main)', bucket: 'pending' },
    ],
  };
  const runner = () => { throw new Error('no gh in tests'); };
  const outcome = await resolveBlockers(pr, runner);
  assert.equal(outcome.status, 'ready', 'BLOCKED must not prevent queueing when only self-referential checks are pending');
});

test('resolveBlockers still refuses UNSTABLE when a real check is failing', async () => {
  const pr = {
    number: 1,
    title: 'bad',
    mergeStateStatus: 'UNSTABLE',
    mergeable: 'MERGEABLE',
    statusCheckRollup: [
      { name: 'test', bucket: 'fail' },
      { name: 'Trunk Merge Queue (main)', bucket: 'pending' },
    ],
  };
  const runner = () => { throw new Error('no gh in tests'); };
  const outcome = await resolveBlockers(pr, runner);
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'ci_failure');
});


test('inspectRepositoryRulesets returns active rulesets from gh api', () => {
  const mockRunner = createRunner([
    {
      status: 0,
      stdout: JSON.stringify([
        { id: 101, name: 'main governance', target: 'branch', enforcement: 'active' },
        { id: 102, name: 'Tag Protection', target: 'tag', enforcement: 'disabled' },
      ]),
      stderr: '',
    },
  ]);
  const result = inspectRepositoryRulesets('IgorGanapolsky/ThumbGate', mockRunner);
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.equal(result.activeRulesets.length, 1);
  assert.equal(result.activeRulesets[0].name, 'main governance');
});

test('inspectRepositoryRulesets handles API failure gracefully', () => {
  const mockRunner = createRunner([
    {
      status: 1,
      stdout: '',
      stderr: '404 Not Found',
    },
  ]);
  const result = inspectRepositoryRulesets('IgorGanapolsky/ThumbGate', mockRunner);
  assert.equal(result.ok, false);
  assert.equal(result.count, 0);
  assert.equal(result.activeRulesets.length, 0);
});

test('sweepStalePrs never closes: rebases behind branches, labels red/idle/conflicting PRs once, skips dependabot and holds, supports dryRun', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { classifyStalePr, sweepStalePrs } = require('../scripts/pr-manager');
  const nowMs = Date.parse('2026-11-06T18:00:00Z');

  const prs = [
    {
      number: 101,
      title: 'chore(deps): bump ws',
      headRefName: 'dependabot/npm_and_yarn/ws-8.18.0',
      isDraft: false,
      updatedAt: '2026-10-20T00:00:00Z',
      author: { login: 'dependabot[bot]' },
      statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE', completedAt: '2026-10-20T00:00:00Z' }],
    },
    {
      number: 102,
      title: 'Trunk merge temp PR',
      headRefName: 'trunk-merge/abc123',
      isDraft: false,
      updatedAt: '2026-10-20T00:00:00Z',
      statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE', completedAt: '2026-10-20T00:00:00Z' }],
    },
    {
      number: 103,
      title: 'feat: red required check over 24h',
      headRefName: 'feat/stale-red',
      baseRefName: 'main',
      isDraft: false,
      updatedAt: '2026-11-04T12:00:00Z',
      statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE', completedAt: '2026-11-04T12:00:00Z' }],
    },
    {
      number: 104,
      title: 'feat: draft idle over 3 days',
      headRefName: 'feat/idle-draft',
      isDraft: true,
      updatedAt: '2026-11-01T12:00:00Z',
      statusCheckRollup: [],
    },
    {
      number: 105,
      title: 'feat: recent draft',
      headRefName: 'feat/recent-draft',
      isDraft: true,
      updatedAt: '2026-11-06T12:00:00Z',
      statusCheckRollup: [],
    },
    {
      number: 106,
      title: 'fix: behind main',
      headRefName: 'fix/behind',
      baseRefName: 'main',
      isDraft: false,
      updatedAt: '2026-11-01T12:00:00Z',
      mergeStateStatus: 'BEHIND',
      statusCheckRollup: [],
    },
    {
      number: 107,
      title: 'fix: conflicting',
      headRefName: 'fix/conflict',
      baseRefName: 'main',
      isDraft: false,
      mergeStateStatus: 'DIRTY',
      mergeable: 'CONFLICTING',
      updatedAt: '2026-11-06T12:00:00Z',
      statusCheckRollup: [],
    },
  ];

  assert.equal(classifyStalePr(prs[0], { nowMs }).action, 'skip');
  assert.equal(classifyStalePr(prs[1], { nowMs }).action, 'skip');
  assert.deepEqual(
    [classifyStalePr(prs[2], { nowMs }).reason, classifyStalePr(prs[2], { nowMs }).label],
    ['red_checks_over_24h', 'needs-fix'],
  );
  assert.deepEqual(
    [classifyStalePr(prs[3], { nowMs }).reason, classifyStalePr(prs[3], { nowMs }).label],
    ['draft_idle_over_3d', 'stale'],
  );
  assert.equal(classifyStalePr(prs[4], { nowMs }).action, 'keep');
  assert.equal(classifyStalePr(prs[5], { nowMs }).action, 'update_branch');
  assert.equal(classifyStalePr(prs[6], { nowMs }).label, 'needs-rebase');

  // Already labelled: no second comment.
  assert.equal(classifyStalePr({ ...prs[2], labels: [{ name: 'needs-fix' }] }, { nowMs }).action, 'keep');
  assert.equal(classifyStalePr({ ...prs[3], labels: ['stale'] }, { nowMs }).action, 'keep');
  // Igor's hold label wins.
  assert.equal(classifyStalePr({ ...prs[5], labels: ['do-not-merge'] }, { nowMs }).action, 'skip');

  const dryCalls = [];
  const drySummary = sweepStalePrs({ dryRun: true, nowMs }, (args) => {
    dryCalls.push(args);
    return { status: 0, stdout: JSON.stringify(prs), stderr: '' };
  });
  assert.equal(drySummary.dryRun, true);
  assert.equal(drySummary.actedCount, 4);
  assert.equal(drySummary.closedCount, 0);
  assert.equal(drySummary.skippedCount, 2);
  assert.equal(drySummary.keptCount, 1);
  assert.equal(dryCalls.length, 1, 'dryRun must only list PRs and never mutate');
  assert.ok(dryCalls[0].includes('1000'), 'sweep must list every open PR, not only the first 100');

  const liveCalls = [];
  const liveSummary = sweepStalePrs({ dryRun: false, nowMs }, (args) => {
    liveCalls.push(args);
    if (args[1] === 'list') {
      return { status: 0, stdout: JSON.stringify(prs), stderr: '' };
    }
    if (args[1] === 'view') {
      const pr = prs.find((p) => String(p.number) === args[2]);
      return { status: 0, stdout: JSON.stringify({ ...pr, state: 'OPEN' }), stderr: '' };
    }
    if (args[0] === 'api' && String(args[1]).includes('actions/runs')) return { status: 0, stdout: '0', stderr: '' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  assert.equal(liveSummary.actedCount, 4);
  for (const call of liveCalls) {
    assert.notEqual(call[1], 'close', 'steward must never close a PR');
    assert.equal(call.includes('--delete-branch'), false, 'steward must never delete branches');
  }
  assert.ok(liveCalls.some((a) => a[1] === 'update-branch' && a[2] === '106' && a.includes('--rebase')));
  assert.ok(liveCalls.some((a) => a[1] === 'edit' && a[2] === '103' && a.includes('needs-fix')));

  // Rebase fails, merge-update fails: flagged needs-rebase, still open.
  const failCalls = [];
  const failSummary = sweepStalePrs({ dryRun: false, nowMs }, (args) => {
    failCalls.push(args);
    if (args[1] === 'list') return { status: 0, stdout: JSON.stringify([prs[5]]), stderr: '' };
    if (args[1] === 'view') return { status: 0, stdout: JSON.stringify({ ...prs[5], state: 'OPEN' }), stderr: '' };
    if (args[1] === 'update-branch') return { status: 1, stdout: '', stderr: 'conflict' };
    if (args[0] === 'api' && String(args[1]).includes('actions/runs')) return { status: 0, stdout: '0', stderr: '' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  assert.equal(failSummary.decisions[0].via, 'flagged');
  assert.ok(failCalls.some((a) => a[1] === 'edit' && a.includes('needs-rebase')));

  // Red checks on a non-main base are not judged: the required set is unknown there.
  const offMain = { ...prs[2], baseRefName: 'release/1.x' };
  assert.equal(classifyStalePr(offMain, { nowMs }).reason, 'required_checks_unknown_for_base');

  // A PR that recovered between listing and acting is left alone.
  const recoveredCalls = [];
  const recoveredSummary = sweepStalePrs({ dryRun: false, nowMs }, (args) => {
    recoveredCalls.push(args);
    if (args[1] === 'list') {
      return { status: 0, stdout: JSON.stringify([prs[2]]), stderr: '' };
    }
    if (args[1] === 'view') {
      return { status: 0, stdout: JSON.stringify({ ...prs[2], state: 'OPEN', statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }] }), stderr: '' };
    }
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  assert.equal(recoveredSummary.actedCount, 0);
  assert.equal(recoveredSummary.decisions[0].reason, 'eligibility_changed');
  assert.equal(recoveredCalls.some((args) => ['close', 'comment', 'edit'].includes(args[1])), false);

  // Without an up-to-date rule GitHub never says BEHIND, and the list says
  // UNKNOWN for conflicts. The steward asks the REST API for both.
  const listed = [
    { number: 201, headRefName: 'fix/far-behind', headRefOid: 'aaa', baseRefName: 'main', isDraft: false, mergeStateStatus: 'UNSTABLE', updatedAt: '2026-11-06T12:00:00Z', statusCheckRollup: [] },
    { number: 202, headRefName: 'fix/conflict-unknown', headRefOid: 'bbb', baseRefName: 'main', isDraft: false, mergeStateStatus: 'UNKNOWN', updatedAt: '2026-11-06T12:00:00Z', statusCheckRollup: [] },
    { number: 203, headRefName: 'fix/barely-behind', headRefOid: 'ccc', baseRefName: 'main', isDraft: false, mergeStateStatus: 'CLEAN', updatedAt: '2026-11-06T12:00:00Z', statusCheckRollup: [] },
  ];
  const api = { 201: ['unstable', '11'], 202: ['dirty', '3'], 203: ['clean', '2'] };
  const enrichCalls = [];
  const enrichSummary = sweepStalePrs({ dryRun: false, nowMs }, (args) => {
    enrichCalls.push(args);
    if (args[0] === 'api') {
      if (String(args[1]).includes('actions/runs')) return { status: 0, stdout: '0', stderr: '' };
      const n = (args[1].match(/pulls\/(\d+)$/) || [])[1];
      if (n) return { status: 0, stdout: api[n][0], stderr: '' };
      const sha = args[1].split('...')[1];
      const pr = listed.find((p) => p.headRefOid === sha);
      return { status: 0, stdout: api[pr.number][1], stderr: '' };
    }
    if (args[1] === 'list') return { status: 0, stdout: JSON.stringify(listed), stderr: '' };
    if (args[1] === 'view') return { status: 0, stdout: JSON.stringify({ ...listed.find((p) => String(p.number) === args[2]), state: 'OPEN' }), stderr: '' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  const byNumber = Object.fromEntries(enrichSummary.decisions.map((d) => [d.number, d]));
  assert.equal(byNumber[201].reason, 'behind_main_by_commits');
  assert.equal(byNumber[201].via, 'merge', 'far-behind branches get a merge update, never a rebase');
  assert.equal(enrichCalls.some((a) => a[1] === 'update-branch' && a[2] === '201' && a.includes('--rebase')), false);
  assert.equal(byNumber[202].label, 'needs-rebase');
  assert.equal(byNumber[203].action, 'keep');
  assert.equal(enrichCalls.some((a) => a[0] === 'api' && a.includes('-X')), false, 'enrichment is read-only');

  // A label the repo lacks is created, and one PR's failure does not stop the rest.
  const labelCalls = [];
  let created = false;
  const labelSummary = sweepStalePrs({ dryRun: false, nowMs }, (args) => {
    labelCalls.push(args);
    if (args[1] === 'list' && args[0] === 'pr') return { status: 0, stdout: JSON.stringify([prs[6], prs[2]]), stderr: '' };
    if (args[1] === 'view') return { status: 0, stdout: JSON.stringify({ ...prs.find((p) => String(p.number) === args[2]), state: 'OPEN' }), stderr: '' };
    if (args[0] === 'label') { created = true; return { status: 0, stdout: '', stderr: '' }; }
    if (args[1] === 'edit' && args[2] === '107' && !created) return { status: 1, stdout: '', stderr: "'needs-rebase' not found" };
    if (args[1] === 'comment' && args[2] === '107') return { status: 1, stdout: '', stderr: 'boom' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  assert.ok(labelCalls.some((a) => a[0] === 'label' && a[1] === 'create' && a[2] === 'needs-rebase'));
  assert.equal(labelSummary.errorCount, 1);
  assert.match(labelSummary.decisions.find((d) => d.number === 107).error, /boom/);
  assert.equal(labelSummary.decisions.find((d) => d.number === 103).applied, true, 'the next PR is still handled');

  const workflowRaw = fs.readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'pr-stale-sweeper.yml'),
    'utf8',
  );
  assert.match(workflowRaw, /node scripts\/pr-manager\.js --sweep-stale/);
  assert.match(workflowRaw, /must be 'true' or 'false'/, 'workflow must reject ambiguous dry_run input');
});

test('sweepStalePrs updates at most three ready PRs per run, oldest first, and none while the queue is deep', () => {
  const { sweepStalePrs } = require('../scripts/pr-manager');
  const mk = (n, extra = {}) => ({
    number: n, state: 'OPEN', title: `pr ${n}`, headRefName: `feat/p${n}`, baseRefName: 'main', isDraft: false,
    createdAt: `2026-12-0${n}T00:00:00Z`, updatedAt: '2026-12-21T00:00:00Z', mergeStateStatus: 'BEHIND',
    statusCheckRollup: [], labels: [], ...extra,
  });
  const prs = [mk(5), mk(1), mk(4), mk(2), mk(3), mk(6, { isDraft: true }), mk(7, { statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE', completedAt: '2026-12-21T00:00:00Z' }] })];
  const run = (queued) => {
    const updated = [];
    const summary = sweepStalePrs({ dryRun: false, nowMs: Date.parse('2026-12-22T00:00:00Z') }, (args) => {
      if (args[0] === 'pr' && args[1] === 'list') return { status: 0, stdout: JSON.stringify(prs), stderr: '' };
      if (args[0] === 'pr' && args[1] === 'view') return { status: 0, stdout: JSON.stringify(prs.find((p) => String(p.number) === args[2])), stderr: '' };
      if (args[0] === 'pr' && args[1] === 'update-branch') { updated.push(Number(args[2])); return { status: 0, stdout: '', stderr: '' }; }
      if (args[0] === 'api' && String(args[1]).includes('actions/runs')) return { status: 0, stdout: String(queued), stderr: '' };
      return { status: 1, stdout: '', stderr: 'unmocked' };
    });
    return { summary, updated };
  };
  assert.deepEqual(run(0).updated, [1, 2, 3], 'three oldest ready PRs only');
  const busy = run(40);
  assert.deepEqual(busy.updated, [], 'no updates while 20+ runs are queued');
  assert.ok(busy.summary.decisions.some((d) => d.reason === 'update_deferred_queue_busy'));

  // An unreadable queue defers updates instead of assuming it is empty.
  const unknown = (() => {
    const updated = [];
    const summary = sweepStalePrs({ dryRun: false, nowMs: Date.parse('2026-12-22T00:00:00Z') }, (args) => {
      if (args[0] === 'pr' && args[1] === 'list') return { status: 0, stdout: JSON.stringify(prs), stderr: '' };
      if (args[0] === 'pr' && args[1] === 'view') return { status: 0, stdout: JSON.stringify(prs.find((p) => String(p.number) === args[2])), stderr: '' };
      if (args[0] === 'pr' && args[1] === 'update-branch') { updated.push(Number(args[2])); return { status: 0, stdout: '', stderr: '' }; }
      return { status: 1, stdout: '', stderr: 'HTTP 403' };
    });
    return { updated, summary };
  })();
  assert.deepEqual(unknown.updated, []);
  assert.ok(unknown.summary.decisions.some((d) => d.reason === 'update_deferred_queue_unknown'));

  // A PR that turned draft after listing is not updated.
  const flipped = [];
  sweepStalePrs({ dryRun: false, nowMs: Date.parse('2026-12-22T00:00:00Z') }, (args) => {
    if (args[0] === 'pr' && args[1] === 'list') return { status: 0, stdout: JSON.stringify([mk(1)]), stderr: '' };
    if (args[0] === 'pr' && args[1] === 'view') return { status: 0, stdout: JSON.stringify(mk(1, { isDraft: true })), stderr: '' };
    if (args[0] === 'pr' && args[1] === 'update-branch') { flipped.push(1); return { status: 0, stdout: '', stderr: '' }; }
    if (args[0] === 'api' && String(args[1]).includes('actions/runs')) return { status: 0, stdout: '0', stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
  });
  assert.deepEqual(flipped, [], 'refreshed draft state is honoured');
});

test('classifyStalePr labels idle drafts and red PRs even when behind main, and workflow caps routine dispatches', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { classifyStalePr } = require('../scripts/pr-manager');
  const nowMs = Date.parse('2026-12-23T18:00:00Z');

  const idleDraftBehind = {
    number: 901,
    isDraft: true,
    baseRefName: 'main',
    mergeStateStatus: 'BEHIND',
    behindBy: 14,
    updatedAt: '2026-12-18T00:00:00Z',
    statusCheckRollup: [],
    labels: [],
  };
  const draftVerdict = classifyStalePr(idleDraftBehind, { nowMs });
  assert.equal(draftVerdict.action, 'label');
  assert.equal(draftVerdict.label, 'stale');

  const redBehind = {
    number: 902,
    isDraft: false,
    baseRefName: 'main',
    mergeStateStatus: 'BEHIND',
    behindBy: 12,
    updatedAt: '2026-12-20T00:00:00Z',
    statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE', completedAt: '2026-12-20T00:00:00Z' }],
    labels: [],
  };
  const redVerdict = classifyStalePr(redBehind, { nowMs });
  assert.equal(redVerdict.action, 'label');
  assert.equal(redVerdict.label, 'needs-fix');

  const workflowRaw = fs.readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'pr-stale-sweeper.yml'),
    'utf8',
  );
  assert.match(workflowRaw, /actions\/runs\?status=queued/);
  assert.match(workflowRaw, /do-not-merge/);
  assert.match(workflowRaw, /\[\$off:\].*\[:5\]/);
});

test('obsoleteStewardLabels and sweepStalePrs auto-clear stale and needs-rebase once conditions clear', () => {
  const { obsoleteStewardLabels, sweepStalePrs } = require('../scripts/pr-manager');
  assert.deepEqual(
    obsoleteStewardLabels({ isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', labels: ['stale', 'needs-rebase'] }),
    ['stale', 'needs-rebase'],
  );
  assert.deepEqual(
    obsoleteStewardLabels({ isDraft: true, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', labels: ['stale', 'needs-rebase'] }),
    [],
  );

  const removed = [];
  const pr = {
    number: 950,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    labels: [{ name: 'needs-rebase' }],
    updatedAt: '2026-12-23T12:00:00Z',
    statusCheckRollup: [],
  };
  const summary = sweepStalePrs({ dryRun: false, nowMs: Date.parse('2026-12-23T18:00:00Z') }, (args) => {
    if (args[0] === 'pr' && args[1] === 'list') return { status: 0, stdout: JSON.stringify([pr]), stderr: '' };
    if (args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')) {
      removed.push(args[args.length - 1]);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  assert.deepEqual(removed, ['needs-rebase']);
  assert.deepEqual(summary.decisions[0].clearedLabels, ['needs-rebase']);
});
