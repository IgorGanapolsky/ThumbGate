'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EVIDENCE_FLOOR,
  assessCitation,
  collectRepositoryEvidence,
  evaluateReadiness,
  formatMarkdown,
  isCliEntrypoint,
} = require('../scripts/a-plus-evidence-scorecard');

function allRepositoryEvidence() {
  return Object.fromEntries(
    Object.keys(collectRepositoryEvidence()).map((key) => [key, true]),
  );
}

function completeLiveEvidence() {
  return {
    production: {
      candidateBuildSha: 'abcdef1234567890',
      deployedBuildSha: 'abcdef1234567890',
      landingVerified: true,
      feedbackLoopVerified: true,
      providerTraceVerified: true,
      loadTestPassed: true,
      p95LatencyMs: 240,
      cacheAndBatchingMeasured: true,
    },
    retrieval: {
      queryTransformationHoldoutPassed: true,
      neuralRerankHoldoutPassed: true,
      llmRerankFailureModesPassed: true,
      externalHoldoutCases: 100,
      judgeCalibrationPassed: true,
    },
    security: {
      tenantPenTestPassed: true,
      failureDrillPassed: true,
    },
    commercial: {
      buyerConversations: 10,
      paymentAsks: 3,
      externalPayments: 1,
      providerRevenueVerified: true,
    },
    evidence: {
      'landing_conversion/live_landing': 'https://thumbgate.ai/health buildSha abcdef1234567890',
      'self_improvement/live_feedback': 'run 46776377429',
      'architecture_honesty/route_trace': 'docs/proof/route-trace.json',
      'query_transformation/hyde_holdout': 'https://github.com/IgorGanapolsky/ThumbGate/actions/runs/1',
      'reranking/neural_holdout': 'docs/proof/neural-holdout.json',
      'reranking/llm_failures': 'docs/proof/llm-rerank-failures.json',
      'evaluation/external_cases': 'docs/proof/external-holdout.jsonl',
      'evaluation/judge_calibration': 'docs/proof/judge-calibration.json',
      'production_controls/live_slo': 'https://thumbgate.ai/numbers',
      'production_controls/cache_batch': 'docs/proof/cache-batch.json',
      'failure_security/penetration_test': 'docs/proof/pentest-report.pdf',
      'failure_security/incident_drill': 'run 46776377430',
      'commercial_validation/buyer_conversations': 'docs/proof/buyer-calls.md',
      'commercial_validation/payment_asks': 'docs/proof/payment-asks.md',
      'commercial_validation/external_payment': 'pi_3NxAbCdEfGhIjK',
      'commercial_validation/provider_truth': 'https://dashboard.stripe.com/payments/pi_3NxAbCdEfGhIjK',
    },
  };
}

test('scorecard fails closed when live and commercial evidence is absent', () => {
  const report = evaluateReadiness({ repo: allRepositoryEvidence() });
  assert.equal(report.atTarget, false);
  assert.notEqual(report.grade, 'A+');
  assert.ok(report.blockers.some((row) => row.evidenceClass === 'production'));
  assert.ok(report.blockers.some((row) => row.evidenceClass === 'provider'));
});

test('a deployed SHA mismatch cannot receive full landing credit', () => {
  const live = completeLiveEvidence();
  live.production.deployedBuildSha = 'different1234567';
  const report = evaluateReadiness({ repo: allRepositoryEvidence(), live });
  const landing = report.areas.find((area) => area.id === 'landing_conversion');
  assert.ok(landing.score < 10);
  assert.equal(report.atTarget, false);
});

test('A+ and 10/10 require every evidence surface', () => {
  const report = evaluateReadiness({
    repo: allRepositoryEvidence(),
    live: completeLiveEvidence(),
  });
  assert.equal(report.score, 10);
  assert.equal(report.grade, 'A+');
  assert.equal(report.atTarget, true);
  assert.equal(report.blockers.length, 0);
});

test('current repository evidence is collected and rendered', () => {
  const repo = collectRepositoryEvidence();
  assert.equal(repo.landingVisualLoop, true);
  assert.equal(repo.deterministicMultiQuery, true);
  assert.equal(repo.commandPositionHardening, true);
  assert.equal(repo.rawFrameworkDecisionDefended, true);
  const markdown = formatMarkdown(evaluateReadiness({ repo }));
  assert.match(markdown, /Target verified: \*\*NO\*\*/);
  assert.match(markdown, /Remaining evidence blockers/);
});

test('CLI entrypoint detection is path-based and import-safe', () => {
  assert.equal(isCliEntrypoint(['node', require.resolve('../scripts/a-plus-evidence-scorecard')]), true);
  assert.equal(isCliEntrypoint(['node', __filename]), false);
  assert.equal(isCliEntrypoint(['node']), false);
});

test('a pass claim with no evidence is capped at the floor and explains itself', () => {
  const live = completeLiveEvidence();
  delete live.evidence['commercial_validation/external_payment'];
  const report = evaluateReadiness({ repo: allRepositoryEvidence(), live });
  const area = report.areas.find((row) => row.id === 'commercial_validation');
  const row = area.checks.find((item) => item.id === 'external_payment');
  assert.equal(row.passed, false);
  assert.equal(row.capped, true);
  assert.match(row.capReason, /no evidence cited/);
  assert.ok(area.score <= EVIDENCE_FLOOR.score);
  assert.equal(area.grade, EVIDENCE_FLOOR.grade);
  assert.equal(report.atTarget, false);
  assert.notEqual(report.grade, 'A+');
  assert.ok(report.blockers.some((item) => item.check === 'external_payment' && item.capReason));
  const markdown = formatMarkdown(report);
  assert.match(markdown, /## Evidence caps/);
  assert.match(markdown, /CAPPED: commercial_validation\/external_payment/);
});

test('a sentence is not evidence', () => {
  const live = completeLiveEvidence();
  live.evidence['self_improvement/live_feedback'] = 'Verified the loop in production, works great.';
  const report = evaluateReadiness({ repo: allRepositoryEvidence(), live });
  const area = report.areas.find((row) => row.id === 'self_improvement');
  assert.equal(area.capped, true);
  assert.match(area.capReasons[0], /only a sentence/);
  assert.ok(area.score <= EVIDENCE_FLOOR.score);
});

test('repository rows are self-evidenced and failed rows are never capped', () => {
  const report = evaluateReadiness({ repo: allRepositoryEvidence() });
  assert.equal(report.capped.length, 0);
  const visual = report.areas[0].checks.find((row) => row.id === 'visual_loop');
  assert.equal(visual.passed, true);
  assert.equal(visual.capped, false);
});

test('citation assessment accepts receipts and rejects prose', () => {
  for (const ok of ['https://thumbgate.ai/health', 'buildSha 35df641', 'run 46776377429', 'PR #5552', 'docs/ops/x.md', 'pi_3NxAbCdEfGh', 'cs_live_a1AbCdEfGhIjKlMnOpQrStUv', 'cs_test_a1AbCdEfGh', ['see', 'https://x.io/a']]) {
    assert.equal(assessCitation(ok).cited, true, String(ok));
  }
  for (const bad of [undefined, null, '', 'verified in prod', 'verified in 2024', 'deadbeef', { note: 'done' }]) {
    assert.equal(assessCitation(bad).cited, false, String(bad));
  }
});
