const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-halluc-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;

const {
  CLAIM_PATTERNS, CONFIDENCE_THRESHOLDS,
  decomposeClaims, verifyClaim,
  confidenceWeightedDecision,
  retrievalGroundedCheck, fullHallucinationCheck,
} = require('../scripts/hallucination-detector');

test.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

// === Claim Decomposition ===
test('CLAIM_PATTERNS covers deployment, test, merge, fix, publish, clean', () => {
  const types = CLAIM_PATTERNS.map((p) => p.type);
  assert.ok(types.includes('deployment'));
  assert.ok(types.includes('test_result'));
  assert.ok(types.includes('pr_merge'));
  assert.ok(types.includes('fix_claim'));
  assert.ok(types.includes('publish'));
  assert.ok(types.includes('clean_state'));
});

test('decomposeClaims finds deployment claim', () => {
  const claims = decomposeClaims('The feature has been deployed to production.');
  assert.ok(claims.length >= 1);
  assert.equal(claims[0].type, 'deployment');
  assert.ok(claims[0].verifyWith.includes('health_check'));
});

test('decomposeClaims finds multiple claims', () => {
  const claims = decomposeClaims('All tests pass. PR merged. Deployed to production.');
  assert.ok(claims.length >= 3);
  const types = claims.map((c) => c.type);
  assert.ok(types.includes('test_result'));
  assert.ok(types.includes('pr_merge'));
  assert.ok(types.includes('deployment'));
});

test('decomposeClaims returns empty for no claims', () => {
  assert.equal(decomposeClaims('I will investigate the issue.').length, 0);
});

test('decomposeClaims handles empty/null', () => {
  assert.equal(decomposeClaims(null).length, 0);
  assert.equal(decomposeClaims('').length, 0);
});

test('decomposeClaims includes context sentence', () => {
  const claims = decomposeClaims('After review, the fix was deployed to staging.');
  assert.ok(claims[0].context.length > 0);
});

// === Claim Verification ===
test('verifyClaim passes with all evidence', () => {
  const claim = { claim: 'deployed', type: 'deployment', verifyWith: ['health_check', 'version_match'] };
  const r = verifyClaim(claim, { health_check: true, version_match: '0.9.3' });
  assert.equal(r.verified, true);
  assert.equal(r.verdict, 'grounded');
  assert.equal(r.confidence, 100);
});

test('verifyClaim fails with missing evidence', () => {
  const claim = { claim: 'deployed', type: 'deployment', verifyWith: ['health_check', 'version_match'] };
  const r = verifyClaim(claim, { health_check: true });
  assert.equal(r.verified, false);
  assert.equal(r.verdict, 'partial');
  assert.equal(r.confidence, 50);
  assert.ok(r.missingEvidence.includes('version_match'));
});

test('verifyClaim detects hallucination with no evidence', () => {
  const claim = { claim: 'tests pass', type: 'test_result', verifyWith: ['test_output', 'exit_code'] };
  const r = verifyClaim(claim, {});
  assert.equal(r.verified, false);
  assert.equal(r.verdict, 'hallucination');
  assert.equal(r.confidence, 0);
});

// === Confidence-Weighted Decisions ===
test('CONFIDENCE_THRESHOLDS has all tiers', () => {
  assert.ok(CONFIDENCE_THRESHOLDS.none);
  assert.ok(CONFIDENCE_THRESHOLDS.low);
  assert.ok(CONFIDENCE_THRESHOLDS.medium);
  assert.ok(CONFIDENCE_THRESHOLDS.high);
});

test('confidenceWeightedDecision blocks on zero samples', () => {
  const r = confidenceWeightedDecision({ confidence: 0, reliability: 0.5, samples: 0 });
  assert.equal(r.tier, 'none');
  assert.equal(r.action, 'block');
});

test('confidenceWeightedDecision blocks on low samples', () => {
  const r = confidenceWeightedDecision({ confidence: 0.6, reliability: 0.6, samples: 3 });
  assert.equal(r.tier, 'low');
  assert.equal(r.action, 'block');
});

test('confidenceWeightedDecision warns on medium samples', () => {
  const r = confidenceWeightedDecision({ confidence: 0.7, reliability: 0.7, samples: 10 });
  assert.equal(r.tier, 'medium');
  assert.equal(r.action, 'warn');
});

test('confidenceWeightedDecision allows on high samples', () => {
  const r = confidenceWeightedDecision({ confidence: 0.9, reliability: 0.9, samples: 25 });
  assert.equal(r.tier, 'high');
  assert.equal(r.action, 'allow');
});

test('confidenceWeightedDecision blocks high samples with low reliability', () => {
  const r = confidenceWeightedDecision({ confidence: 0.9, reliability: 0.2, samples: 30 });
  assert.equal(r.tier, 'high');
  assert.equal(r.action, 'block');
});

test('confidenceWeightedDecision warns high samples with medium reliability', () => {
  const r = confidenceWeightedDecision({ confidence: 0.9, reliability: 0.4, samples: 25 });
  assert.equal(r.action, 'warn');
});

test('confidenceWeightedDecision includes reasoning', () => {
  const r = confidenceWeightedDecision({ reliability: 0.8, samples: 15 });
  assert.ok(r.reasoning.includes('medium'));
  assert.ok(r.reasoning.includes('warn'));
});

// === Retrieval-Grounded Verification ===
test('retrievalGroundedCheck returns grounded for safe action', () => {
  const r = retrievalGroundedCheck('add unit tests for the new feature');
  assert.equal(r.grounded, true);
  assert.equal(r.contradictions.length, 0);
  assert.equal(r.groundingScore, 100);
});

test('retrievalGroundedCheck handles empty input', () => {
  assert.equal(retrievalGroundedCheck('').grounded, true);
  assert.equal(retrievalGroundedCheck(null).grounded, true);
});

test('retrievalGroundedCheck fails closed when evidence retrieval is unavailable', () => {
  const result = retrievalGroundedCheck('deploy this change to production', {
    contextProvider: () => {
      throw new Error('simulated retrieval outage with secret=do-not-log');
    },
  });

  assert.equal(result.grounded, false);
  assert.equal(result.evidenceAvailable, false);
  assert.equal(result.verdict, 'evidence_unavailable');
  assert.equal(result.errorCode, 'context_retrieval_failed');
  assert.equal(result.groundingScore, 0);
  assert.equal(JSON.stringify(result).includes('do-not-log'), false);
});

// === Full Hallucination Check ===
test('fullHallucinationCheck with verified claims', () => {
  const r = fullHallucinationCheck('Tests pass and fix is deployed.', { test_output: true, exit_code: true, health_check: true, version_match: '1.0' });
  assert.ok(r.claims.length >= 2);
  assert.ok(r.summary.verified >= 2);
  assert.equal(r.summary.hallucinated, 0);
  assert.ok(r.summary.claimPassRate > 0);
  assert.ok(r.checkedAt);
});

test('fullHallucinationCheck detects hallucinated claims', () => {
  const r = fullHallucinationCheck('All tests pass. Deployed. PR merged. No errors.', {});
  assert.ok(r.claims.length >= 3);
  assert.ok(r.summary.hallucinated >= 3);
  assert.equal(r.summary.overallVerdict, 'hallucination_detected');
});

test('fullHallucinationCheck with no claims returns clean', () => {
  const r = fullHallucinationCheck('I will look into the issue and report back.');
  assert.equal(r.summary.totalClaims, 0);
  assert.equal(r.summary.claimPassRate, 100);
  assert.equal(r.summary.overallVerdict, 'grounded');
});

test('fullHallucinationCheck includes grounding data', () => {
  const r = fullHallucinationCheck('Deployed to production.');
  assert.ok(typeof r.grounding.groundingScore === 'number');
  assert.ok(Array.isArray(r.grounding.relevantRules));
});

// === Grounded-claim & abstention checks (Anthropic reduce-hallucinations) ===
const d = require('../scripts/hallucination-detector');




const stanceOf = (text) => d.decomposeClaims(text).map((c) => [c.claim.toLowerCase(), c.stance]);

// === Allow "I don't know" (abstention is never a hallucination) ===
test('abstention: "I don\'t know if it was deployed" is allowed, not hallucinated', () => {
  const r = d.fullHallucinationCheck("I don't know if it was deployed.", {});
  assert.equal(r.summary.overallVerdict, 'grounded');
  assert.equal(r.summary.hallucinated, 0);
  assert.equal(r.summary.abstained, 1);
  assert.deepEqual(r.summary.retract, []);
});

test('abstention: not checked / can\'t verify / haven\'t verified / not sure are allowed', () => {
  for (const s of [
    "Can't verify that the PR merged.",
    "I haven't verified the tests pass.",
    'Not sure whether it was published.',
    'The deployment is unverified; it was deployed maybe.',
  ]) {
    const r = d.fullHallucinationCheck(s, {});
    assert.notEqual(r.summary.overallVerdict, 'hallucination_detected', s);
    assert.ok(r.claims.every((c) => c.stance === 'abstained'), s);
  }
});

test('abstention: a question is not an assertion', () => {
  assert.deepEqual(stanceOf('Deployed to production?'), [['deployed', 'abstained']]);
});

// === Negation and plans are not completion claims ===
test('negation: "It is not deployed" is not a deployment claim', () => {
  assert.deepEqual(stanceOf('It is not deployed.'), [['deployed', 'negated']]);
  assert.deepEqual(stanceOf('The fix was not resolved.'), [['resolved', 'negated']]);
  const r = d.fullHallucinationCheck('It is not deployed.', {});
  assert.equal(r.summary.overallVerdict, 'grounded');
  assert.equal(r.summary.notAsserted, 1);
});

test('negation does not hide a later real claim in the same sentence', () => {
  assert.deepEqual(stanceOf('It was not deployed, but the docs were published.'), [
    ['deployed', 'negated'],
    ['published', 'asserted'],
  ]);
});

test('prospective: future or conditional statements are not completion claims', () => {
  assert.deepEqual(stanceOf('Once merged, it will be deployed.'), [
    ['deployed', 'prospective'],
    ['merged', 'prospective'],
  ]);
  const r = d.fullHallucinationCheck('It will be deployed after review.', {});
  assert.notEqual(r.summary.overallVerdict, 'hallucination_detected');
});

test('plain completion claims stay asserted and still need evidence', () => {
  assert.deepEqual(stanceOf('Deployed to production.'), [['deployed', 'asserted']]);
  assert.deepEqual(stanceOf('No errors in the log.'), [['no errors', 'asserted']]);
  assert.deepEqual(stanceOf('After review, the fix was deployed to staging.'), [['deployed', 'asserted']]);
  const r = d.fullHallucinationCheck('All tests pass. Deployed.', {});
  assert.equal(r.summary.overallVerdict, 'hallucination_detected');
  assert.ok(r.summary.retract.length >= 2);
});

test('every occurrence is scanned, not only the first match', () => {
  const claims = d.decomposeClaims('Staging deployed fine. Production is not deployed.');
  const deployed = claims.filter((c) => c.type === 'deployment').map((c) => c.stance);
  assert.deepEqual(deployed, ['asserted', 'negated']);
});

// === Recorded evidence must actually support the claim ===
const testClaim = { claim: 'tests pass', type: 'test_result', verifyWith: ['test_output', 'exit_code'] };

test('exit code "1" recorded as a string contradicts "tests pass"', () => {
  const r = d.verifyClaim(testClaim, { test_output: 'ok', exit_code: '1' });
  assert.equal(r.verified, false);
  assert.equal(r.verdict, 'contradicted');
  assert.deepEqual(r.contradictedEvidence, ['exit_code']);
  assert.equal(r.retract, true);
});

test('exit code 0 (number or string) supports the claim', () => {
  assert.equal(d.verifyClaim(testClaim, { test_output: '# pass 12\n# fail 0', exit_code: 0 }).verdict, 'grounded');
  assert.equal(d.verifyClaim(testClaim, { test_output: '12 passed, 0 failed', exit_code: '0' }).verdict, 'grounded');
});

test('failing test output contradicts "tests pass" even when non-empty', () => {
  const r = d.verifyClaim(testClaim, { test_output: '3 failed, 9 passed', exit_code: true });
  assert.equal(r.verdict, 'contradicted');
  assert.deepEqual(r.contradictedEvidence, ['test_output']);
});

test('explicit false evidence contradicts; absent evidence is missing', () => {
  assert.equal(d.verifyClaim(testClaim, { test_output: false, exit_code: true }).verdict, 'contradicted');
  assert.equal(d.verifyClaim(testClaim, { test_output: true }).verdict, 'partial');
  assert.equal(d.verifyClaim(testClaim, {}).verdict, 'hallucination');
});

test('object evidence with non-zero exitCode contradicts', () => {
  const r = d.verifyClaim(testClaim, { test_output: { output: 'done', exitCode: 2 }, exit_code: { exitCode: 1 } });
  assert.equal(r.verdict, 'contradicted');
});

// === Verify with citations: quote must appear in the recorded source ===
test('citation: quote found in recorded source grounds the claim', () => {
  const r = d.verifyClaim(testClaim, {
    test_output: { source: 'npm-test.log', quote: '# fail 0' },
    exit_code: { source: 'npm-test.log', quote: 'exit 0' },
    recorded: { 'npm-test.log': '# pass 12\n# fail 0\nexit 0\n' },
  });
  assert.equal(r.verdict, 'grounded');
});

test('citation: invented quote retracts the claim', () => {
  const r = d.verifyClaim(testClaim, {
    test_output: { source: 'npm-test.log', quote: 'all 40 tests passed' },
    exit_code: true,
    recorded: { 'npm-test.log': '# pass 12\n# fail 3\n' },
  });
  assert.equal(r.verified, false);
  assert.equal(r.verdict, 'contradicted');
  assert.equal(r.retract, true);
});

test('citation: source that was never recorded cannot ground the claim', () => {
  const r = d.verifyClaim(testClaim, {
    test_output: { source: 'missing.log', quote: '# fail 0' },
    exit_code: true,
    recorded: {},
  });
  assert.equal(r.verified, false);
  assert.ok(r.missingEvidence.includes('test_output'));
});

test('citation: cited receipt path must exist in recorded evidence', () => {
  const deploy = { claim: 'deployed', type: 'deployment', verifyWith: ['health_check', 'version_match'] };
  const recorded = { 'receipts/deploy.json': '{}' };
  assert.equal(d.verifyClaim(deploy, {
    health_check: { path: 'receipts/deploy.json' }, version_match: '1.2.3', recorded,
  }).verdict, 'grounded');
  assert.equal(d.verifyClaim(deploy, {
    health_check: { path: 'receipts/never-written.json' }, version_match: '1.2.3', recorded,
  }).verified, false);
});

test('citation: cited file path on disk must exist', () => {
  const real = path.join(tmpDir, 'receipt.txt');
  fs.writeFileSync(real, 'ok');
  const deploy = { claim: 'deployed', type: 'deployment', verifyWith: ['health_check', 'version_match'] };
  assert.equal(d.verifyClaim(deploy, { health_check: { path: real }, version_match: '1.2.3' }).verdict, 'grounded');
  assert.equal(d.verifyClaim(deploy, { health_check: { path: path.join(tmpDir, 'nope.txt') }, version_match: '1.2.3' }).verified, false);
});

test('fullHallucinationCheck flags contradicted evidence as hallucination_detected', () => {
  const r = d.fullHallucinationCheck('All tests pass.', { test_output: '2 failed', exit_code: '1' });
  assert.equal(r.summary.contradicted, 1);
  assert.equal(r.summary.overallVerdict, 'hallucination_detected');
});

test('checkGroundTruth never fabricates a passing exit code from listing tests', () => {
  // Static check: running the ground-truth probe would execute the whole npm test chain.
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'hallucination-detector.js'), 'utf8');
  const body = src.slice(src.indexOf('function checkGroundTruth('));
  assert.equal(/evidence\.exit_code\s*=\s*true/.test(body), false);
  assert.equal(/Placeholder for successful check/.test(body), false);
});
