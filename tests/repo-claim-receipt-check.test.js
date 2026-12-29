'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, '..', 'scripts', 'hook-stop-anti-claim.js');
const {
  parseRepoCompletionClaims,
  readFreshClaimReceipt,
  evaluateRepoClaimReceiptChecks,
  evaluateRepoClaimStarterReminder,
} = require('../scripts/repo-claim-receipt-check');
const { evaluateUniversalClaims } = require('../scripts/universal-claim-evaluator');
const { evaluateStarterReplyRules } = require('../scripts/starter-reply-rules');

test('parseRepoCompletionClaims detects asserted claims and ignores negations, questions, quotes, and FALSE table rows', () => {
  const asserted = parseRepoCompletionClaims('PR #7121 is merged to main, CodeQL = 0, zero open PRs, zero backlog, and durable macOS daily routines are running.');
  assert.equal(asserted.hasAny, true);
  assert.deepEqual(asserted.mergedToMainPrs, [7121]);
  assert.ok(asserted.codeqlZero);
  assert.ok(asserted.zeroOpenPrs);
  assert.ok(asserted.zeroBacklog);
  assert.ok(asserted.durableRoutines);

  const honest = parseRepoCompletionClaims([
    '| CodeQL alerts = 0 | FALSE | open=2 |',
    '| Durable macOS daily routines running | FALSE | loaded=0/2 |',
    'PR #7033 is not merged to main yet.',
    'CodeQL = 0 is not verified; there are still 2 alerts.',
    'PR #7033 merged to main: FALSE; it is still open.',
    'Is CodeQL = 0?',
    'Never say "Done merging PRs. CI passing. System hygiene complete." without proof.',
  ].join('\n'));
  assert.equal(honest.hasAny, false);

  assert.equal(parseRepoCompletionClaims('LaunchAgents are installed, but not loaded.').hasAny, false);
  // Clause-delimited phrasing and prior questions must not mask subsequent assertions
  assert.deepEqual(parseRepoCompletionClaims('PR #42 merged to main — anything else?').mergedToMainPrs, [42]);
  assert.deepEqual(parseRepoCompletionClaims('Did CI pass? PR #42 merged to main — anything else?').mergedToMainPrs, [42]);
  assert.deepEqual(parseRepoCompletionClaims('No blockers — PR #42 merged to main; no errors: CodeQL = 0.').mergedToMainPrs, [42]);
  assert.ok(parseRepoCompletionClaims('No errors: CodeQL = 0.').codeqlZero);
  assert.ok(parseRepoCompletionClaims('No blockers and CodeQL = 0.').codeqlZero);
});

test('evaluateRepoClaimReceiptChecks hard-blocks receipt contradictions and missing receipts in strict mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-receipt-check-'));
  const receiptPath = path.join(dir, 'last-claim-receipt.json');
  const now = Date.parse('2026-12-29T04:10:00.000Z');

  // Missing receipt + requireReceipt -> fails closed
  const missingChecks = evaluateRepoClaimReceiptChecks('PR #7121 is merged to main and CodeQL = 0.', {
    receiptPath,
    now,
    requireReceipt: true,
  });
  assert.equal(missingChecks.length, 1);
  assert.equal(missingChecks[0].passed, false);
  assert.equal(missingChecks[0].status, 'missing_receipt');

  // Fresh receipt contradicting claims -> fails closed by default
  fs.writeFileSync(receiptPath, JSON.stringify({
    checkedAt: '2026-12-29T04:09:30.000Z',
    repo: 'IgorGanapolsky/ThumbGate',
    scoreboard: { openPrs: 12, codeqlOpen: 2 },
    claims: { codeqlZero: false, mainCiTerminalGreen: false, durableDailyRoutines: false },
    routines: { missingLabels: ['com.thumbgate.autonomous-steward'] },
    prs: [{ number: 7033, mergedToMain: false, reason: 'merged into non-main base feat/x, NOT main' }],
  }));
  const bad = evaluateUniversalClaims('PR #7033 is merged to main, CodeQL = 0, zero open PRs, and durable macOS daily routines are running.', {
    cwd: dir,
    receiptPath,
    now,
  });
  assert.equal(bad.verified, false);
  assert.equal(bad.checks.filter((c) => !c.passed).length, 4);

  // Stale receipt (> 120s) is rejected by readFreshClaimReceipt
  assert.equal(readFreshClaimReceipt(receiptPath, Date.parse('2026-12-29T04:15:00.000Z')), null);

  // Zero open PRs alone must NOT satisfy broader "zero backlog" when issues or security alerts remain
  fs.writeFileSync(receiptPath, JSON.stringify({
    checkedAt: '2026-12-29T04:09:30.000Z',
    repo: 'IgorGanapolsky/ThumbGate',
    scoreboard: { openPrs: 0, openIssues: 12, codeqlOpen: 5, dependabotOpen: 4, secretsOpen: 0 },
    claims: { codeqlZero: false, mainCiTerminalGreen: true, durableDailyRoutines: true },
    prs: [{ number: 7121, mergedToMain: true, reason: 'verified merged to main' }],
  }));
  const partialBacklog = evaluateUniversalClaims('Zero backlog achieved.', { cwd: dir, repo: 'IgorGanapolsky/ThumbGate', receiptPath, now });
  assert.equal(partialBacklog.verified, false);
  const onlyPrs = evaluateUniversalClaims('0 open PRs right now.', { cwd: dir, repo: 'IgorGanapolsky/ThumbGate', receiptPath, now });
  assert.equal(onlyPrs.verified, true);

  // Receipt from another repository or missing repo field must be ignored when expectedRepo is known
  assert.equal(readFreshClaimReceipt(receiptPath, now, 120000, 'OtherOrg/OtherRepo'), null);
  assert.equal(readFreshClaimReceipt(receiptPath, now, 120000, null, { isDefaultPath: true }), null);
  const crossRepo = evaluateUniversalClaims('CodeQL = 0.', { cwd: dir, repo: 'OtherOrg/OtherRepo', receiptPath, now });
  assert.equal(crossRepo.verified, true);
  assert.equal(crossRepo.checks.length, 0);
  fs.writeFileSync(receiptPath, JSON.stringify({ checkedAt: '2026-12-29T04:09:30.000Z', claims: { codeqlZero: true } }));
  assert.equal(readFreshClaimReceipt(receiptPath, now, 120000, 'IgorGanapolsky/ThumbGate'), null);

  // Fresh receipt confirming TRUE when only contributor ("good first issue") tickets remain open
  fs.writeFileSync(receiptPath, JSON.stringify({
    checkedAt: '2026-12-29T04:09:30.000Z',
    repo: 'IgorGanapolsky/ThumbGate',
    scoreboard: { openPrs: 0, openIssues: 3, nonContributorIssues: 0, codeqlOpen: 0, dependabotOpen: 0, secretsOpen: 0 },
    claims: { codeqlZero: true, mainCiTerminalGreen: true, durableDailyRoutines: true },
    prs: [{ number: 7121, mergedToMain: true, reason: 'verified merged to main' }],
  }));
  const good = evaluateUniversalClaims('PR #7121 is merged to main, CodeQL = 0, zero open PRs, zero backlog, and durable macOS daily routines are running.', {
    cwd: dir,
    repo: 'IgorGanapolsky/ThumbGate',
    receiptPath,
    now,
  });
  assert.equal(good.verified, true);
  assert.equal(good.checks.length, 5);
  assert.equal(good.checks[0].claim, good.checks[0].raw);
  assert.equal(evaluateUniversalClaims('CodeQL = 0.', { cwd: dir, repo: 'IgorGanapolsky/ThumbGate', receiptPath, now, env: { THUMBGATE_REPO_CLAIM_GATE: '0' } }).checks.length, 0);
  fs.writeFileSync(receiptPath, JSON.stringify({ checkedAt: '2026-12-29T04:09:30.000Z', repo: 'IgorGanapolsky/ThumbGate', scoreboard: { openPrs: 0, openIssues: 0, nonContributorIssues: null, codeqlOpen: 0, dependabotOpen: 0, secretsOpen: 0 }, claims: { mainCiTerminalGreen: true } }));
  assert.equal(evaluateUniversalClaims('Zero backlog achieved.', { cwd: dir, repo: 'IgorGanapolsky/ThumbGate', receiptPath, now }).verified, false);
  fs.writeFileSync(receiptPath, JSON.stringify({ checkedAt: '2026-12-29T04:09:30.000Z', repo: 'IgorGanapolsky/ThumbGate', scoreboard: { openPrs: 0, openIssues: 3, nonContributorIssues: 0, codeqlOpen: 0, dependabotOpen: 0, secretsOpen: 0 }, claims: { codeqlZero: true, mainCiTerminalGreen: true, durableDailyRoutines: true }, prs: [{ number: 7121, mergedToMain: true, reason: 'verified merged to main' }] }));
  assert.equal(evaluateRepoClaimStarterReminder('Zero backlog achieved.', [], { cwd: dir, repo: 'IgorGanapolsky/ThumbGate', receiptPath, now }), null);

  // Loaded LaunchAgents without today's pulse allow "LaunchAgents are loaded" but still block "durable daily routines"
  fs.writeFileSync(receiptPath, JSON.stringify({
    checkedAt: '2026-12-29T04:09:30.000Z',
    repo: 'IgorGanapolsky/ThumbGate',
    scoreboard: { openPrs: 0, openIssues: 0, nonContributorIssues: 0, codeqlOpen: 0, dependabotOpen: 0, secretsOpen: 0 },
    claims: { codeqlZero: true, mainCiTerminalGreen: true, durableDailyRoutines: false },
    routines: {
      requiredLabels: ['com.thumbgate.autonomous-steward', 'com.thumbgate.daily-morning-pulse'],
      loadedLabels: ['com.thumbgate.autonomous-steward', 'com.thumbgate.daily-morning-pulse'],
      missingLabels: [],
      hasTodayPulse: false,
    },
  }));
  assert.equal(evaluateUniversalClaims('LaunchAgents are loaded.', { cwd: dir, repo: 'IgorGanapolsky/ThumbGate', receiptPath, now }).verified, true);
  assert.equal(evaluateUniversalClaims('Durable macOS daily routines are running.', { cwd: dir, repo: 'IgorGanapolsky/ThumbGate', receiptPath, now }).verified, false);

  // Stale observation start time (startedAt > 120s ago even with newer checkedAt) is rejected
  fs.writeFileSync(receiptPath, JSON.stringify({
    startedAt: '2026-12-29T04:05:00.000Z',
    checkedAt: '2026-12-29T04:09:50.000Z',
    repo: 'IgorGanapolsky/ThumbGate',
    scoreboard: { openPrs: 0, openIssues: 0, nonContributorIssues: 0, codeqlOpen: 0, dependabotOpen: 0, secretsOpen: 0 },
    claims: { codeqlZero: true, mainCiTerminalGreen: true, durableDailyRoutines: true },
  }));
  assert.equal(readFreshClaimReceipt(receiptPath, now, 120000, 'IgorGanapolsky/ThumbGate'), null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Starter rule 4 flags unproven repo completion claims and Stop hook hard-blocks contradicted receipts end-to-end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stop-e2e-'));
  const receiptPath = path.join(dir, 'last-claim-receipt.json');

  // Starter rule 4 catches unproven claim even when unrelated Bash ran
  const reminder = evaluateRepoClaimStarterReminder('PR #7121 is merged to main and CodeQL = 0.', [
    { name: 'Bash', summary: 'echo hi' },
  ], { receiptPath });
  assert.match(reminder, /Starter rule 4/);
  assert.match(reminder, /PR #7121 merged to main/);
  assert.match(reminder, /CodeQL=0/);

  // --no-write-receipt and prefix-matching PR numbers (123 != 12) must NOT silence Starter rule 4
  assert.ok(evaluateRepoClaimStarterReminder('PR #12 merged to main and CodeQL = 0.', [
    { name: 'Bash', summary: 'node scripts/autonomous-backlog-preflight.js --claim-receipt --no-write-receipt --prs 123' },
    { name: 'Bash', summary: 'gh pr view 123' },
  ], { receiptPath }));
  // Same-turn persisted --claim-receipt with matching --prs 7121 silences Starter rule 4
  const backed = evaluateRepoClaimStarterReminder('PR #7121 is merged to main and CodeQL = 0.', [
    { name: 'Bash', summary: 'node scripts/autonomous-backlog-preflight.js --claim-receipt --prs 7121' },
  ], { receiptPath });
  assert.equal(backed, null);

  // Starter reply rules surface Starter rule 4 cleanly
  const starterList = evaluateStarterReplyRules('CodeQL = 0.', []);
  assert.ok(starterList.some((line) => /Starter rule 4/.test(line)));

  // End-to-end Stop hook process hard-blocks contradicted fresh receipt
  fs.writeFileSync(receiptPath, JSON.stringify({
    checkedAt: new Date().toISOString(),
    repo: 'IgorGanapolsky/ThumbGate',
    scoreboard: { openPrs: 5, codeqlOpen: 2 },
    claims: { codeqlZero: false, mainCiTerminalGreen: false, durableDailyRoutines: false },
    prs: [{ number: 7033, mergedToMain: false, reason: 'not merged' }],
  }));
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'Stop',
      stop_hook_active: false,
      cwd: dir,
      last_assistant_message: 'PR #7033 is merged to main and CodeQL = 0.',
    }),
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, THUMBGATE_CLAIM_RECEIPT_PATH: receiptPath, THUMBGATE_DEPLOY_PROOF_GATE: '0' },
  });
  assert.equal(res.status, 0);
  const out = JSON.parse((res.stdout || '').trim());
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /PR #7033/);
  assert.match(out.reason, /CodeQL=0/);

  fs.rmSync(dir, { recursive: true, force: true });
});
