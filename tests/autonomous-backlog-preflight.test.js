'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  auditLaunchAgentPlists,
  checkAncestorOfMain,
  classifyIssue,
  classifyPullRequest,
  evaluateClaimReceipt,
  evaluatePreflight,
  findFileCollisions,
  findHotFileCollisions,
  formatClaimReceiptMarkdown,
  ghJson,
  hasPulseOnLocalDay,
  paginateCheckRuns,
  paginateOpenPrFiles,
  paginateReviewThreadCount,
  parseEntireFindingListOutput,
  selectLatestCheckRuns,
  toLocalCalendarDay,
  writeClaimReceiptFile,
} = require('../scripts/autonomous-backlog-preflight');

test('classifyPullRequest marks green non-draft PRs with 0 threads and 0 Entire findings ready_to_merge even with needs-igor', () => {
  const res = classifyPullRequest(
    { number: 7041, title: 'fix(grader): protect outbound asks', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', labels: ['needs-igor'] },
    { checks: [{ name: 'CI full suite', conclusion: 'SUCCESS' }, { name: 'Entire Gates', conclusion: 'SUCCESS' }], unresolvedThreads: 0, entireFindings: [] }
  );
  assert.equal(res.bucket, 'ready_to_merge');
  assert.equal(res.actionable, true);
});

test('classifyPullRequest honors do-not-merge, igor-review, and explicit draft holds', () => {
  const byLabel = classifyPullRequest(
    { number: 6853, title: 'Checkout email', isDraft: false, labels: ['do-not-merge'] },
    { checks: [{ name: 'CI full suite', conclusion: 'SUCCESS' }] }
  );
  assert.equal(byLabel.bucket, 'hold_owner');
  assert.equal(byLabel.actionable, false);

  const byTitle = classifyPullRequest(
    { number: 6870, title: '[HOLD: Igor wording review] docs(legal): remove thumbgate.app', isDraft: true, labels: ['stale'] },
    { checks: [{ name: 'CI full suite', conclusion: 'SUCCESS' }] }
  );
  assert.equal(byTitle.bucket, 'hold_owner');
  assert.equal(byTitle.actionable, false);
});

test('classifyPullRequest separates Entire findings, GitHub review threads, CI failures, conflicts, and duplicates', () => {
  const entireRes = classifyPullRequest(
    { number: 7040, title: 'fix(security): redos', isDraft: false, mergeable: 'MERGEABLE' },
    {
      checks: [{ name: 'CI full suite', conclusion: 'SUCCESS' }],
      entireFindings: [{ id: '01MAVYBV8QCW', severity: 'High', status: 'open' }],
    }
  );
  assert.equal(entireRes.bucket, 'needs_entire_fix');

  const threadRes = classifyPullRequest(
    { number: 7032, title: 'fix(gates): help screens', isDraft: false, mergeable: 'MERGEABLE' },
    { checks: [{ name: 'CI full suite', conclusion: 'SUCCESS' }], unresolvedThreads: 2 }
  );
  assert.equal(threadRes.bucket, 'needs_thread_fix');

  const dirtyRes = classifyPullRequest(
    { number: 6946, title: 'real-app tests', isDraft: true, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' },
    { checks: [] }
  );
  assert.equal(dirtyRes.bucket, 'needs_rebase');

  const dupRes = classifyPullRequest(
    { number: 6858, title: 'old PR', isDraft: true, mergeable: 'CONFLICTING' },
    { supersededBy: 7032 }
  );
  assert.equal(dupRes.bucket, 'duplicate');
  assert.equal(dupRes.supersededBy, 7032);
});

test('classifyPullRequest marks green unblocked draft as ready_to_undraft and keeps stacked PRs waiting on base', () => {
  const res = classifyPullRequest(
    { number: 7038, title: '[TG-25] Narrow command patterns', isDraft: true, baseRefName: 'main', mergeable: 'MERGEABLE' },
    { checks: [{ name: 'CI full suite', conclusion: 'SUCCESS' }, { name: 'Entire Gates', status: 'IN_PROGRESS' }] }
  );
  assert.equal(res.bucket, 'ready_to_undraft');
  assert.equal(res.actionable, true);

  const stacked = classifyPullRequest(
    { number: 7049, title: 'part 3', isDraft: true, baseRefName: 'stack2/double-thumbs-surfaces', mergeable: 'MERGEABLE' },
    { checks: [{ name: 'CI full suite', conclusion: 'SUCCESS' }] }
  );
  assert.equal(stacked.bucket, 'stacked_waiting_base');
  assert.equal(stacked.actionable, false);
});

test('classifyIssue separates contributor-open, external-portal docs-drift, and actionable issues', () => {
  assert.equal(classifyIssue({ number: 1, title: 'Add adapter', labels: ['good first issue'] }).bucket, 'contributor_open');
  assert.equal(
    classifyIssue({ number: 5946, title: 'Docs drift', labels: ['docs-drift'], body: 'Update at claude.ai/directory/manage' }).bucket,
    'external_portal'
  );
  assert.equal(classifyIssue({ number: 6634, title: 'Design review missing on main', labels: ['design-review'] }).bucket, 'actionable');
});

test('auditLaunchAgentPlists flags /private/tmp paths and test webhook placeholders', () => {
  const findings = auditLaunchAgentPlists([
    { file: 'com.thumbgate.schedule.thumbgate-slow-loop.plist', content: 'require("/private/tmp/thumbgate-tg-13/scripts/slow-loop.js")' },
    { file: 'com.thumbgate.schedule.thumbgate-daily-digest.plist', content: 'webhookUrl: "https://hooks.slack.com/test"' },
    { file: 'com.thumbgate.autonomous-steward.plist', content: '/Users/iganapolsky/.local/bin/thumbgate-autonomous-steward.sh' },
  ]);
  assert.equal(findings.length, 2);
  assert.deepEqual(findings.map((f) => f.kind), ['ephemeral_tmp_path', 'placeholder_webhook']);
});

test('evaluatePreflight detects duplicates, sets needsAgent=false on clean state, and true on security alerts', () => {
  const clean = evaluatePreflight({
    prs: [
      { number: 6870, title: '[HOLD: Igor wording review] legal', isDraft: true, checks: [{ name: 'CI', conclusion: 'SUCCESS' }] },
    ],
    issues: [
      { number: 5946, title: 'Docs drift', labels: ['docs-drift'], body: 'Update at claude.ai/directory/manage' },
    ],
    security: { codeScanningOpen: 0, dependabotOpen: 0, secretScanningOpen: 0 },
    prodHealth: { ok: true, version: '1.105.0', buildSha: '86b0ecfee', degraded: false },
    plistIssues: [],
  });
  assert.equal(clean.needsAgent, false);
  assert.equal(clean.counts.heldPrs, 1);

  const dirty = evaluatePreflight({
    prs: [
      { number: 7032, title: 'fix(gates): help screens (replaces #6858)', isDraft: false, mergeable: 'MERGEABLE', checks: [{ name: 'CI', conclusion: 'SUCCESS' }] },
      { number: 6858, title: 'old help screens', isDraft: true, mergeable: 'CONFLICTING', checks: [] },
    ],
    issues: [],
    security: { codeScanningOpen: 3, dependabotOpen: 0, secretScanningOpen: 0 },
    prodHealth: { ok: true, version: '1.105.0', buildSha: '86b0ecfee', degraded: false },
    plistIssues: [],
  });
  assert.equal(dirty.needsAgent, true);
  assert.equal(dirty.buckets.duplicate.length, 1);
  assert.equal(dirty.buckets.duplicate[0].number, 6858);
  assert.equal(dirty.counts.openCodeQL, 3);
});

test('parseEntireFindingListOutput parses table rows from entire trail finding list', () => {
  const sample = [
    '  ID            SEV     STATUS  FRESHNESS  LOCATION                         SUMMARY',
    '  01MAVP9N4Z27  Medium  open    current    scripts/gates-engine.js:2306     Preserve cross-runner matching',
    '  01MAVP7R8J6D  Low     open    current    tests/command-family.test.js:143 Comment mismatch',
  ].join('\n');
  const parsed = parseEntireFindingListOutput(sample);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].id, '01MAVP9N4Z27');
  assert.equal(parsed[0].severity, 'Medium');
  assert.equal(parsed[0].status, 'open');
});

test('evaluatePreflight fails closed when any collection error occurs even with healthy prod', () => {
  const report = evaluatePreflight({
    prs: [],
    issues: [],
    security: { codeScanningOpen: 0, dependabotOpen: 0, secretScanningOpen: 0 },
    prodHealth: { ok: true, version: '1.105.0', buildSha: '86b0ecfee', degraded: false },
    plistIssues: [],
    collectionErrors: ['pr_list_failed', 'code_scanning_alerts_failed'],
  });
  assert.equal(report.ok, false);
  assert.equal(report.needsAgent, true);
  assert.equal(report.counts.collectionErrors, 2);

  const prRes = classifyPullRequest(
    { number: 7053, title: 'ops', isDraft: false, mergeable: 'MERGEABLE', collectionError: 'review_threads_query_failed' },
    { checks: [{ name: 'CI', conclusion: 'SUCCESS' }] }
  );
  assert.equal(prRes.bucket, 'collection_error');
  assert.equal(prRes.actionable, true);
});

test('paginateReviewThreadCount follows GraphQL cursors across pages and fails closed on errors or cycles', () => {
  const pages = [
    {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
              nodes: [{ isResolved: true }, { isResolved: true }],
            },
          },
        },
      },
    },
    {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: 'cursor-2' },
              nodes: [{ isResolved: false }, { isResolved: true }],
            },
          },
        },
      },
    },
  ];
  const seen = [];
  const res = paginateReviewThreadCount((cursor) => {
    seen.push(cursor);
    return cursor === null ? pages[0] : pages[1];
  });
  assert.deepEqual(seen, [null, 'cursor-1']);
  assert.deepEqual(res, { ok: true, count: 1 });

  const failed = paginateReviewThreadCount(() => null);
  assert.equal(failed.ok, false);

  const cyclic = paginateReviewThreadCount(() => pages[0]);
  assert.equal(cyclic.ok, false);
  assert.equal(cyclic.error, 'review_threads_cursor_cycle');
});

test('selectLatestCheckRuns keeps a newer queued rerun with null started_at over an older completed success', () => {
  const selected = selectLatestCheckRuns([
    { id: 100, name: 'CI full suite', status: 'completed', conclusion: 'success', started_at: '2026-12-28T01:00:00Z' },
    { id: 205, name: 'CI full suite', status: 'queued', conclusion: null, started_at: null },
  ]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].status, 'queued');
  assert.equal(selected[0].conclusion, null);

  const prRes = classifyPullRequest(
    { number: 7053, title: 'ops', isDraft: false, mergeable: 'MERGEABLE' },
    { checks: selected, unresolvedThreads: 0 }
  );
  assert.equal(prRes.bucket, 'pending_ci');
});

test('classifyPullRequest blocks ready_to_merge on REVIEW_REQUIRED and CHANGES_REQUESTED', () => {
  const req = classifyPullRequest(
    { number: 7053, title: 'ops', isDraft: false, mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED' },
    { checks: [{ name: 'CI', conclusion: 'SUCCESS' }], unresolvedThreads: 0 }
  );
  assert.equal(req.bucket, 'hold_owner');
  assert.equal(req.actionable, false);

  const chg = classifyPullRequest(
    { number: 7053, title: 'ops', isDraft: false, mergeable: 'MERGEABLE', reviewDecision: 'CHANGES_REQUESTED' },
    { checks: [{ name: 'CI', conclusion: 'SUCCESS' }], unresolvedThreads: 0 }
  );
  assert.equal(chg.bucket, 'needs_thread_fix');
});

test('paginateCheckRuns collects pages beyond 100 runs and fails closed on truncation', () => {
  const p1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `chk-${i}`, status: 'completed', conclusion: 'success' }));
  const p2 = [{ id: 101, name: 'CI full suite', status: 'completed', conclusion: 'failure' }];
  const res = paginateCheckRuns((page) => ({ total_count: 101, check_runs: page === 1 ? p1 : p2 }));
  assert.equal(res.ok, true);
  assert.equal(res.checks.find((c) => c.name === 'CI full suite').conclusion, 'failure');

  const truncated = paginateCheckRuns(() => ({ total_count: 150, check_runs: p2 }));
  assert.equal(truncated.ok, false);
  assert.equal(truncated.error, 'check_runs_truncated');
});

test('evaluatePreflight triggers needsAgent when main CI has failing checks or Entire fails', () => {
  const redMain = evaluatePreflight({
    prs: [], issues: [], security: { codeScanningOpen: 0, dependabotOpen: 0, secretScanningOpen: 0 },
    prodHealth: { ok: true, version: '1.105.0', buildSha: '86b0ecfee', degraded: false },
    mainCi: { ok: false, sha: '447d02a9f', failing: ['CI full suite'], pending: [] },
    plistIssues: [],
  });
  assert.equal(redMain.ok, false);
  assert.equal(redMain.needsAgent, true);
});

test('evaluateClaimReceipt rejects stacked non-main merges, unverified session timers, and stale CI SHAs', () => {
  const receipt = evaluateClaimReceipt({
    checkedAt: '2026-12-28T18:00:00Z',
    scoreboard: { openIssues: 9, openPrs: 46, readyPrs: 29, draftPrs: 17, codeqlOpen: 3, dependabotOpen: 0, secretsOpen: 0, advisoriesOpen: 1 },
    mainSha: '88c4d5a4a1111111',
    mainCi: { id: 52344140925, sha: '88c4d5a4a1111111', status: 'in_progress', conclusion: null },
    prs: [
      { number: 7053, state: 'closed', merged: true, baseRef: 'main', mergeCommitSha: 'eeaf589ef', isAncestorOfMain: true },
      { number: 7033, state: 'closed', merged: true, baseRef: 'feat/agent-4388-self-grade', mergeCommitSha: '72a18dc62', isAncestorOfMain: false },
      { number: 7040, state: 'open', merged: false, baseRef: 'main', mergeCommitSha: null, isAncestorOfMain: false },
    ],
    launchctlOutput: '123 0 com.igor.thumbgate-daily-update\n',
    pulseLines: [],
  });

  assert.equal(receipt.claims.allRequestedPrsMergedToMain, false);
  assert.equal(receipt.prs[0].mergedToMain, true);
  assert.equal(receipt.prs[1].mergedToMain, false);
  assert.match(receipt.prs[1].reason, /non-main base feat\/agent-4388-self-grade/);
  assert.equal(receipt.prs[2].mergedToMain, false);
  assert.equal(receipt.claims.mainCiTerminalGreen, false);
  assert.equal(receipt.claims.codeqlZero, false);
  assert.equal(receipt.claims.durableDailyRoutines, false);
  assert.equal(receipt.routines.missingLabels.length, 2);

  const md = formatClaimReceiptMarkdown(receipt);
  assert.match(md, /SCOREBOARD: Issues=9 \| OpenPRs=46 \(ready=29, draft=17\) \| CodeQL=3/);
  assert.match(md, /PR #7033 merged to main \| FALSE/);
  assert.match(md, /Durable macOS daily routines running \| FALSE/);
});

test('evaluateClaimReceipt marks all claims TRUE only when every live invariant holds', () => {
  const receipt = evaluateClaimReceipt({
    checkedAt: '2026-12-28T18:30:00Z',
    scoreboard: { openIssues: 8, openPrs: 0, readyPrs: 0, draftPrs: 0, codeqlOpen: 0, dependabotOpen: 0, secretsOpen: 0, advisoriesOpen: 1 },
    mainSha: 'abc123456789',
    mainCi: { id: 999, sha: 'abc123456789', status: 'completed', conclusion: 'success' },
    prs: [{ number: 7040, state: 'closed', merged: true, baseRef: 'main', mergeCommitSha: 'abc123456789', isAncestorOfMain: true }],
    launchctlOutput: '-\t0\tcom.thumbgate.autonomous-steward\n-\t0\tcom.thumbgate.daily-morning-pulse\n',
    pulseLines: ['{"checkedAt":"2026-12-28T12:45:00Z","ok":true}'],
  });
  assert.equal(receipt.claims.allRequestedPrsMergedToMain, true);
  assert.equal(receipt.claims.mainCiTerminalGreen, true);
  assert.equal(receipt.claims.codeqlZero, true);
  assert.equal(receipt.claims.durableDailyRoutines, true);
});

test('findFileCollisions and findHotFileCollisions detect overlapping open PRs before branching', () => {
  const openPrs = [
    { number: 7064, title: 'hotloop A', isDraft: false, headRefName: 'fix/a', files: ['scripts/lesson-retrieval.js', 'tests/package-boundary.test.js'] },
    { number: 7069, title: 'hotloop B', isDraft: false, headRefName: 'fix/b', files: ['scripts/lesson-retrieval.js'] },
    { number: 7040, title: 'redos', isDraft: false, headRefName: 'fix/redos', files: ['scripts/gates-engine.js', 'tests/package-boundary.test.js'] },
  ];
  const col = findFileCollisions(openPrs, ['./scripts/lesson-retrieval.js', 'scripts/clean-new-file.js']);
  assert.equal(col.hasCollisions, true);
  assert.equal(col.collisions.length, 1);
  assert.equal(col.collisions[0].file, 'scripts/lesson-retrieval.js');
  assert.deepEqual(col.collisions[0].prs.map((p) => p.number), [7064, 7069]);

  const noCol = findFileCollisions(openPrs, ['scripts/lesson-retrieval.js'], { excludePr: 7064 });
  assert.equal(noCol.collisions[0].prs.length, 1);
  assert.equal(noCol.collisions[0].prs[0].number, 7069);

  const hot = findHotFileCollisions(openPrs);
  assert.deepEqual(hot.map((h) => h.file), ['scripts/lesson-retrieval.js', 'tests/package-boundary.test.js']);
});

test('evaluateClaimReceipt preserves lookup failures as unknown instead of reporting zero open PRs', () => {
  const receipt = evaluateClaimReceipt({
    checkedAt: '2026-12-28T18:30:00Z',
    scoreboard: {
      openIssues: null,
      openPrs: null,
      readyPrs: null,
      draftPrs: null,
      codeqlOpen: null,
      dependabotOpen: 0,
      secretsOpen: 0,
      advisoriesOpen: 1,
    },
    mainSha: 'abc123456789',
    mainCi: { id: 1, sha: 'abc123456789', status: 'completed', conclusion: 'success' },
  });
  assert.equal(receipt.claims.scoreboardComplete, false);
  assert.equal(receipt.claims.codeqlZero, false);
  assert.equal(receipt.scoreboard.openPrs, null);
  assert.match(receipt.scoreboardLine, /OpenPRs=unknown \(ready=unknown, draft=unknown\)/);
  assert.match(receipt.scoreboardLine, /CodeQL=unknown/);
  assert.doesNotMatch(receipt.scoreboardLine, /OpenPRs=0/);
  const md = formatClaimReceiptMarkdown(receipt);
  assert.match(md, /Scoreboard lookups complete \| FALSE/);
  assert.match(md, /CodeQL alerts = 0 \| FALSE \| open=unknown/);
});

test('evaluateClaimReceipt compares pulse timestamps in scheduler local calendar day across UTC midnight', () => {
  const receipt = evaluateClaimReceipt({
    checkedAt: '2026-12-29T01:00:00Z',
    timeZone: 'America/New_York',
    scoreboard: { openIssues: 0, openPrs: 0, readyPrs: 0, draftPrs: 0, codeqlOpen: 0, dependabotOpen: 0, secretsOpen: 0, advisoriesOpen: 0 },
    mainSha: 'abc123456789',
    mainCi: { id: 2, sha: 'abc123456789', status: 'completed', conclusion: 'success' },
    launchctlOutput: '-\t0\tcom.thumbgate.autonomous-steward\n-\t0\tcom.thumbgate.daily-morning-pulse\n',
    pulseLines: ['{"timestamp":"2026-12-28T07:45:00-0500","ok":true}'],
  });
  assert.equal(receipt.routines.dayPrefix, '2026-12-28');
  assert.equal(receipt.routines.hasTodayPulse, true);
  assert.equal(receipt.claims.durableDailyRoutines, true);

  assert.equal(toLocalCalendarDay('2026-12-29T01:00:00Z', 'America/New_York'), '2026-12-28');
  assert.equal(
    hasPulseOnLocalDay(['{"timestamp":"2026-12-27T07:45:00-0500","ok":true}'], '2026-12-28', 'America/New_York'),
    false
  );
});

test('paginateOpenPrFiles follows both pullRequests and files cursors and fails closed on errors or cycles', () => {
  const prPages = {
    null: {
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: true, endCursor: 'pr-c1' },
            nodes: [{
              number: 7001,
              title: 'large PR',
              isDraft: false,
              headRefName: 'feat/large',
              files: {
                pageInfo: { hasNextPage: true, endCursor: 'file-c1' },
                nodes: [{ path: 'a.js' }],
              },
            }],
          },
        },
      },
    },
    'pr-c1': {
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              number: 7002,
              title: 'second page PR',
              isDraft: true,
              headRefName: 'feat/page2',
              files: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ path: 'c.js' }],
              },
            }],
          },
        },
      },
    },
  };
  const filePages = {
    '7001:file-c1': {
      data: {
        repository: {
          pullRequest: {
            files: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ path: 'b.js' }],
            },
          },
        },
      },
    },
  };
  const res = paginateOpenPrFiles(
    (c) => prPages[String(c)],
    (num, c) => filePages[`${num}:${c}`]
  );
  assert.equal(res.ok, true);
  assert.equal(res.prs.length, 2);
  assert.deepEqual(res.prs[0].files, ['a.js', 'b.js']);
  assert.deepEqual(res.prs[1].files, ['c.js']);

  const failedFilePage = paginateOpenPrFiles((c) => prPages[String(c)], () => null);
  assert.equal(failedFilePage.ok, false);
  assert.equal(failedFilePage.error, 'pr_7001_files_page_failed');

  const cyclePr = paginateOpenPrFiles(() => prPages.null, (num, c) => filePages[`${num}:${c}`]);
  assert.equal(cyclePr.ok, false);
  assert.equal(cyclePr.error, 'open_pr_files_cursor_cycle');
});

test('checkAncestorOfMain uses compact ?per_page=1 --jq compare and falls back to git merge-base', () => {
  let capturedArgs = null;
  const viaApi = checkAncestorOfMain({
    repo: 'IgorGanapolsky/ThumbGate',
    mergeCommitSha: 'f0e8650ac',
    mainSha: '56a29de48',
    ghJsonFn: (args) => {
      capturedArgs = args;
      return { status: 'ahead', ahead_by: 32, behind_by: 0 };
    },
    runCmdFn: () => { throw new Error('should not invoke git when API succeeds'); },
  });
  assert.deepEqual(viaApi, { ok: true, isAncestor: true, error: null });
  assert.ok(capturedArgs.includes('repos/IgorGanapolsky/ThumbGate/compare/f0e8650ac...56a29de48?per_page=1'));
  assert.ok(capturedArgs.includes('--jq'));

  const viaGitTrue = checkAncestorOfMain({
    mergeCommitSha: 'f0e8650ac',
    mainSha: '56a29de48',
    ghJsonFn: () => null,
    runCmdFn: () => ({ ok: true, status: 0, stdout: '' }),
  });
  assert.deepEqual(viaGitTrue, { ok: true, isAncestor: true, error: null });

  const viaGitFalse = checkAncestorOfMain({
    mergeCommitSha: 'deadbeef1',
    mainSha: '56a29de48',
    ghJsonFn: () => null,
    runCmdFn: () => ({ ok: false, status: 1, stdout: '', stderr: '' }),
  });
  assert.deepEqual(viaGitFalse, { ok: true, isAncestor: false, error: null });

  const viaGitErr = checkAncestorOfMain({
    mergeCommitSha: 'deadbeef1',
    mainSha: '56a29de48',
    ghJsonFn: () => null,
    runCmdFn: () => ({ ok: false, status: 128, stdout: '', stderr: 'not a git repository' }),
  });
  assert.deepEqual(viaGitErr, { ok: false, isAncestor: false, error: 'ancestor_lookup_failed' });

  const receipt = evaluateClaimReceipt({
    prs: [{ number: 7109, state: 'closed', merged: true, baseRef: 'main', mergeCommitSha: 'f0e8650ac', isAncestorOfMain: false, ancestorError: 'ancestor_lookup_failed' }],
  });
  assert.equal(receipt.prs[0].mergedToMain, false);
  assert.equal(receipt.prs[0].reason, 'ancestor_lookup_failed');
});

test('ghJson retries transient errors but fails fast on HTTP 404/422, and writeClaimReceiptFile persists JSON atomically', () => {
  let calls = 0;
  const recovered = ghJson(['api', 'repos/x/y'], {
    retries: 2,
    runCmdFn: () => {
      calls += 1;
      if (calls < 3) return { ok: false, status: 1, stderr: 'connect: can\'t assign requested address' };
      return { ok: true, status: 0, stdout: '{"ok":true}' };
    },
  });
  assert.deepEqual(recovered, { ok: true });
  assert.equal(calls, 3);

  let notFoundCalls = 0;
  const missing = ghJson(['api', 'repos/x/missing'], {
    retries: 2,
    runCmdFn: () => {
      notFoundCalls += 1;
      return { ok: false, status: 1, stderr: 'gh: Not Found (HTTP 404)' };
    },
  });
  assert.equal(missing, null);
  assert.equal(notFoundCalls, 1);

  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-receipt-write-'));
  const target = path.join(dir, 'last-claim-receipt.json');
  const sample = { checkedAt: '2026-12-29T04:00:00.000Z', claims: { codeqlZero: true } };
  assert.equal(writeClaimReceiptFile(sample, target), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), sample);
  fs.rmSync(dir, { recursive: true, force: true });
});
