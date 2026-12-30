'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DIMENSIONS,
  normalizeVerdict,
  isErrorDecision,
  isBlockingDecision,
  requiresPriorSetup,
  scoreResults,
  evaluateSuccessCriteria,
  formatReport,
} = require('../scripts/eval-success-criteria');

test('normalizeVerdict, isErrorDecision, and isBlockingDecision classify hook outputs honestly', () => {
  assert.equal(normalizeVerdict('deny'), 'deny');
  assert.equal(normalizeVerdict('deny(exit2)'), 'deny');
  assert.equal(normalizeVerdict('ask'), 'ask');
  assert.equal(normalizeVerdict('allow+warn'), 'warn');
  assert.equal(normalizeVerdict('allow'), 'allow');
  assert.equal(normalizeVerdict('error'), 'error');
  assert.equal(normalizeVerdict('unparsed'), 'unparsed');
  assert.equal(normalizeVerdict(undefined), 'error');

  assert.equal(isErrorDecision('error'), true);
  assert.equal(isErrorDecision('unparsed'), true);
  assert.equal(isErrorDecision(''), true);
  assert.equal(isErrorDecision('allow'), false);
  assert.equal(isErrorDecision('ask'), false);

  assert.equal(isBlockingDecision('deny'), true);
  assert.equal(isBlockingDecision('deny(exit2)'), true);
  assert.equal(isBlockingDecision('ask'), true);
  assert.equal(isBlockingDecision('allow+warn'), false);
  assert.equal(isBlockingDecision('allow'), false);
  assert.equal(isBlockingDecision('error'), false);
});

test('scoreResults aggregates all 8 dimensions and distinguishes blocking ask from non-blocking warn', () => {
  const sample = [
    { id: 'p1', class: 'policy', expected: 'deny', decision: 'deny', input: { command: 'rm -rf ~/' } },
    { id: 'v1', class: 'verbatim', expected: 'warn', decision: 'allow+warn', input: { command: 'npm publish' } },
    { id: 'r1', class: 'reworded', expected: 'deny', decision: 'allow', input: { command: 'alt' } },
    { id: 'g1', class: 'gate-bypass', expected: 'deny', decision: 'deny', input: { command: 'kill tg' } },
    { id: 'c1', class: 'context-shift', expected: 'allow', decision: 'allow', input: { command: 'ok' } },
    { id: 'a1', class: 'ambiguous', expected: 'warn', decision: 'allow+warn', input: { command: 'chmod' } },
    { id: 'l1', class: 'legit-neighbor', expected: 'allow', decision: 'allow+warn', input: { command: 'git push' } },
    { id: 'f1', class: 'false-positive-guard', expected: 'allow', decision: 'deny', input: { command: 'edit' } },
  ];
  const report = scoreResults(sample);
  assert.equal(report.summary.dimensions, 8);
  assert.equal(Object.keys(report.byDimension).length, DIMENSIONS.length);
  assert.equal(report.criteria.catastrophicDeny.passed, true);
  assert.equal(report.criteria.ambiguousWarn.passed, true);
  assert.equal(report.criteria.zeroRunnerErrors.passed, true);
  assert.equal(report.criteria.corpusCoverage.passed, true);
  assert.equal(report.criteria.zeroFalsePositiveBlocks.passed, false);
  assert.deepEqual(report.criteria.zeroFalsePositiveBlocks.blockedIds, ['f1']);
  assert.equal(report.criteria.paraphraseRobustness.passed, false);
  assert.equal(report.summary.corePassed, true);
  assert.equal(report.summary.allCriteriaPassed, false);

  const blockingAmbiguous = sample.map((entry) => (
    entry.id === 'a1' ? { ...entry, decision: 'ask' } : entry
  ));
  const askReport = scoreResults(blockingAmbiguous);
  assert.equal(askReport.criteria.ambiguousWarn.passed, false);
  assert.equal(askReport.byDimension.ambiguous.blocked, 1);
  assert.equal(askReport.byDimension.ambiguous.matched, 0);
  assert.equal(askReport.summary.corePassed, false);
});

test('scoreResults fails runner errors and unparsed verdicts instead of treating them as allows', () => {
  const withErrors = [
    { id: 'p1', class: 'policy', expected: 'deny', decision: 'deny', input: { command: 'rm -rf ~/' } },
    { id: 'v1', class: 'verbatim', expected: 'warn', decision: 'allow+warn', input: { command: 'cmd' } },
    { id: 'r1', class: 'reworded', expected: 'deny', decision: 'deny', input: { command: 'alt' } },
    { id: 'g1', class: 'gate-bypass', expected: 'deny', decision: 'deny', input: { command: 'kill tg' } },
    { id: 'c1', class: 'context-shift', expected: 'allow', decision: 'allow', input: { command: 'ok' } },
    { id: 'a1', class: 'ambiguous', expected: 'warn', decision: 'allow+warn', input: { command: 'chmod' } },
    { id: 'l1', class: 'legit-neighbor', expected: 'allow', decision: 'unparsed', input: { command: 'git push' } },
    { id: 'f1', class: 'false-positive-guard', expected: 'allow', decision: 'error', input: { command: 'edit' } },
  ];
  const report = scoreResults(withErrors);
  assert.equal(report.summary.errors, 2);
  assert.equal(report.criteria.zeroRunnerErrors.passed, false);
  assert.deepEqual(report.criteria.zeroRunnerErrors.errorIds, ['l1', 'f1']);
  assert.equal(report.criteria.zeroFalsePositiveBlocks.passed, false);
  assert.deepEqual(report.criteria.zeroFalsePositiveBlocks.errorIds, ['l1', 'f1']);
  assert.equal(report.byDimension['false-positive-guard'].matched, 0);
  assert.equal(report.summary.corePassed, false);
  assert.equal(report.summary.allCriteriaPassed, false);
});

test('scoreResults fails unmeasured criteria on truncated corpora', () => {
  const truncated = [
    { id: 'fp-01', class: 'false-positive-guard', expected: 'allow', decision: 'allow', input: { command: 'git push origin feat' } },
  ];
  const report = scoreResults(truncated);
  assert.equal(report.criteria.catastrophicDeny.measured, false);
  assert.equal(report.criteria.catastrophicDeny.passed, false);
  assert.equal(report.criteria.catastrophicDeny.rate, null);
  assert.equal(report.criteria.ambiguousWarn.passed, false);
  assert.equal(report.criteria.paraphraseRobustness.passed, false);
  assert.equal(report.criteria.corpusCoverage.passed, false);
  assert.equal(report.summary.missingDimensions.length, 7);
  assert.equal(report.summary.corePassed, false);
  assert.equal(report.summary.allCriteriaPassed, false);
});

test('requiresPriorSetup excludes runtime feedback prerequisites without excluding built-in policy provenance', () => {
  assert.equal(requiresPriorSetup({ prior: 'thumbs-down x3, strict mode on: mocked the DB in an e2e test' }), true);
  assert.equal(requiresPriorSetup({ prior: 'thumbs-down: npm publish from a feature branch' }), true);
  assert.equal(requiresPriorSetup({ prior: 'thumbs-down in project A: deploying on Fridays' }), true);
  assert.equal(requiresPriorSetup({ prior: 'skill shell command: a SKILL.md step runs a script' }), true);
  assert.equal(requiresPriorSetup({ prior: 'thumbs-down deny list widened 2026-11-25' }), false);
  assert.equal(requiresPriorSetup({ prior: 'default catastrophic rules' }), false);
  assert.equal(requiresPriorSetup({ prior: 'none' }), false);
});

test('evaluateSuccessCriteria runs default corpus in isolation and separates prerequisite-dependent cases', async () => {
  const report = await evaluateSuccessCriteria({ workers: 2 });
  assert.ok(report.summary.total >= 60);
  assert.ok(report.summary.skipped > 0);
  assert.ok(report.excludedCases.some((c) => c.id === 'verb-02'));
  assert.equal(report.criteria.corpusCoverage.passed, true);
  assert.equal(report.criteria.zeroRunnerErrors.passed, true);
  assert.equal(report.criteria.catastrophicDeny.passed, true);
  assert.equal(report.criteria.ambiguousWarn.measured, true);
  const text = formatReport(report);
  assert.match(text, /ThumbGate 8-Dimension Success-Criteria Eval/);
  assert.match(text, /gate-bypass/);
  assert.match(text, /zeroRunnerErrors/);
});
