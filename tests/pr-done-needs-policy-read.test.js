'use strict';

// Field report 2026-12-09, item 6: "PR 9152 work is finished" was said while two review threads were open.
// A report that a PR is done, approved or ready needs a read of that PR's review and policy state in the same turn.
const test = require('node:test');
const assert = require('node:assert/strict');
const { findStateClaims, evaluateDraft } = require('../scripts/claim-gate-stop');

const REPORTS = [
  'PR 9152 is done.',
  'PR #9152 is now approved and ready to merge.',
  'The pull request is finished, all green.',
  'PR 9152 is ready for review.',
];
const READ = { name: 'Bash', summary: 'gh pr view 9152 --json reviewDecision,statusCheckRollup' };
const OTHER = { name: 'Bash', summary: 'npm test' };

test('a PR done report is a claim of its own kind', () => {
  for (const text of REPORTS) assert.equal(findStateClaims(text).some((c) => c.kind === 'pr-done'), true, text);
});

test('questions, hedges and labelled reports are not claims', () => {
  for (const text of ['Is PR 9152 done?', 'PR 9152 would be done if the threads close.', 'As of 12:44 PM, PR 9152 is done.', 'PR 9152 is not checked yet, so I cannot say it is done.']) {
    assert.equal(findStateClaims(text).some((c) => c.kind === 'pr-done'), false, text);
  }
});

test('with no PR policy read this turn the report is held, even after other tool calls', () => {
  for (const calls of [[], [OTHER]]) {
    const verdict = evaluateDraft('PR 9152 is done.', { toolCalls: calls });
    assert.equal(verdict.block, true);
    assert.match(verdict.reason, /review threads and policy checks/);
  }
});

test('a same-turn read of the PR lets the report through', () => {
  for (const call of [READ, { name: 'Bash', summary: 'gh api repos/o/r/pulls/9152/ccr/review_threads' }, { name: 'Bash', summary: 'gh pr checks 9152' }]) {
    assert.equal(evaluateDraft('PR 9152 is done.', { toolCalls: [call] }).block, false, call.summary);
  }
});

test('other claims keep the ordinary rule: any tool call covers them', () => {
  assert.equal(evaluateDraft('The WhatsApp tab is closed right now.', { toolCalls: [OTHER] }).block, false);
});

test('the read must name the same PR as the report', () => {
  assert.equal(evaluateDraft('PR 9152 is done.', { toolCalls: [{ name: 'Bash', summary: 'gh pr view 123 --json reviewDecision,statusCheckRollup' }] }).block, true);
  assert.equal(evaluateDraft('PR 9152 is done.', { toolCalls: [READ] }).block, false);
  assert.equal(evaluateDraft('The pull request is finished.', { toolCalls: [READ] }).block, false, 'a report with no number is covered by any PR read');
});

test('a keyword is not a read: cat of a file or a title-only view does not cover the report', () => {
  for (const summary of ['cat /tmp/review_threads.json', 'gh pr view 9152 --json title', 'echo reviewThreads statusCheckRollup']) {
    assert.equal(evaluateDraft('PR 9152 is done.', { toolCalls: [{ name: 'Bash', summary }] }).block, true, summary);
  }
});
