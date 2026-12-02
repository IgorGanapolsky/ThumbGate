#!/usr/bin/env node
'use strict';

/**
 * Fail-closed A+ readiness scorecard.
 *
 * A passing unit test or a checked-in module is repository evidence, not live
 * production or commercial proof. This scorecard keeps those surfaces separate
 * and awards A+/10 only when every check in every area is verified.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SCORECARD_VERSION = '2026-12-02.1';

/**
 * Evidence cap and grade floor (issue #5551, folded in from the A+ Loop).
 *
 * A row that claims a pass on a non-repository surface (production, provider,
 * security review, commercial) must cite a receipt in the live evidence file:
 * a URL, a commit SHA, a run/issue/PR id, or a repo-relative file path. A row
 * with no citation, or a citation that is only a sentence, is capped: it does
 * not count as passed, and its area cannot score above the documented floor.
 * Repository and deterministic-eval rows are scanned by this script in the
 * same run, so the scan itself is their evidence.
 */
const EVIDENCE_FLOOR = Object.freeze({ score: 6, grade: 'D' });
const SELF_EVIDENCED_CLASSES = new Set(['repository', 'deterministic-eval']);
const RECEIPT_PATTERNS = [
  { kind: 'url', re: /\bhttps?:\/\/[^\s/$.?#][^\s]*/i },
  { kind: 'sha', re: /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i },
  { kind: 'id', re: /(?:#\d{2,}\b|\b(?:run|job|issue|pr|pull|ticket)[\s_:#-]*\d{3,}\b)/i },
  { kind: 'provider-id', re: /\b(?:pi|ch|in|cs|sub|cus|txn)_(?:(?:live|test)_)?[A-Za-z0-9]{8,}\b/ },
  { kind: 'path', re: /(?:^|\s)(?:\.{0,2}\/)?[\w.-]+\/[\w./-]*\.[a-z0-9]{1,8}\b/i },
];

function read(root, relativePath) {
  try {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
  } catch {
    return '';
  }
}

function hasAll(text, needles) {
  return needles.every((needle) => text.includes(needle));
}

function safeEval(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function collectRepositoryEvidence(root = ROOT) {
  const landing = read(root, 'public/index.html');
  const feedback = read(root, 'scripts/feedback-loop.js');
  const promotion = read(root, 'scripts/auto-promote-gates.js');
  const buyerPaths = read(root, 'scripts/buyer-paths.js');
  const hook = read(root, 'scripts/hook-pre-tool-use.js');
  const gatesEngine = read(root, 'scripts/gates-engine.js');
  const gateEvasionMatrix = read(root, 'tests/gate-evasion-matrix.test.js');
  const retrieval = read(root, 'scripts/lesson-retrieval.js');
  const crossEncoder = read(root, 'scripts/cross-encoder-reranker.js');
  const productionArchitecture = read(root, 'docs/RAG_PRODUCTION_ARCHITECTURE.md');
  const packageJson = read(root, 'package.json');

  let qualitySuitePassed = false;
  let rerankGoldenPassed = false;
  if (root === ROOT) {
    qualitySuitePassed = safeEval(() => require('./eval-quality-suite').runSuite().report.passed);
    rerankGoldenPassed = safeEval(() => require('./rerank-quality-eval').evaluate().pass);
  }

  return {
    // The homepage was cut to one install path in #5540: the loop diagrams moved
    // off the page but stay served from public/assets/diagrams, and the second
    // buyer route (/go/diagnostic-pay) now lives in buyer-paths, not the hero.
    landingVisualLoop: landing.includes('hero-thumbs')
      && ['before-after.svg', 'self-improving-thumbs-loop.svg']
        .every((file) => fs.existsSync(path.join(root, 'public/assets/diagrams', file))),
    landingBuyerRoutes: landing.includes('/checkout/pro')
      && hasAll(buyerPaths, ['/go/pro', '/go/sprint', '/diagnostic']),
    feedbackRewardReachable: feedback.includes('scoreFeedbackReward('),
    feedbackPromotionReachable: promotion.includes('promote') && hook.includes('retrieveWithRerankingSync'),
    preventionChangePromoted: feedback.includes('whatToChange')
      && feedback.includes('promotion'),
    architectureNamesHonest: hasAll(productionArchitecture, [
      'LLM-as-a-judge output is diagnostic',
      'A heuristic score is never',
      'does not get to override a hard gate',
    ]),
    deterministicMultiQuery: retrieval.includes('buildQueryVariants'),
    hydeExplicitAndBounded: hasAll(retrieval, ['hydeGenerator', 'hydeApplied', 'hydeProvider']),
    rerankProductionWired: crossEncoder.includes("require('./rerank-pipeline')")
      && crossEncoder.includes('rerankPipelineSync(query, candidates'),
    rerankProvenance: hasAll(crossEncoder, [
      'pairwiseHeuristicScore',
      'crossEncoderScore',
      'reranker',
    ]),
    rerankGoldenPassed,
    qualitySuitePassed,
    requestEnvelope: fs.existsSync(path.join(root, 'scripts/request-envelope.js')),
    hardBudgets: fs.existsSync(path.join(root, 'scripts/tier-budget-guard.js')),
    degradedRetrievalFlags: fs.existsSync(path.join(root, 'scripts/retrieval-quality-tier.js')),
    structuredOutputValidation: fs.existsSync(path.join(root, 'scripts/rag-structured-output.js')),
    tenantAclBeforeRetrieval: hasAll(productionArchitecture, [
      'Filtering must happen before',
      'Missing/mismatched tenant or principal',
    ]),
    commandPositionHardening: hasAll(gatesEngine, [
      'LITERAL_COMMAND_SUBSTITUTION_HEADS',
      'canonicalizeLiteralCommandSubstitutionHead',
    ]) && gateEvasionMatrix.includes('literal command substitution'),
    rawFrameworkDecisionDefended: hasAll(productionArchitecture, [
      '## Framework decision',
      'LangChain',
      'LangGraph',
      'LlamaIndex',
      '## One complete RAG request',
    ]),
    scorecardInMainTest: packageJson.includes('test:a-plus-evidence'),
  };
}

function check(id, label, passed, evidenceClass, remediation) {
  return {
    id,
    label,
    passed: passed === true,
    evidenceClass,
    remediation: passed === true ? null : remediation,
  };
}

function citationText(citation) {
  if (citation == null) return '';
  if (Array.isArray(citation)) return citation.map(citationText).filter(Boolean).join(' ');
  if (typeof citation === 'object') return Object.values(citation).map(citationText).filter(Boolean).join(' ');
  return String(citation).trim();
}

/**
 * Decide whether a citation is a receipt or only a sentence.
 * Returns { cited, receipts, reason }.
 */
function assessCitation(citation) {
  const text = citationText(citation);
  if (!text) return { cited: false, receipts: [], reason: 'no evidence cited' };
  const receipts = RECEIPT_PATTERNS
    .filter(({ re }) => re.test(text))
    .map(({ kind }) => kind);
  if (receipts.length === 0) {
    return { cited: false, receipts, reason: 'evidence is only a sentence (no URL, SHA, run id or file path)' };
  }
  return { cited: true, receipts, reason: null };
}

function applyEvidenceCap(area, row, citations) {
  const key = `${area.id}/${row.id}`;
  if (SELF_EVIDENCED_CLASSES.has(row.evidenceClass)) {
    row.evidence = row.passed ? 'repository scan in this run' : null;
    row.capped = false;
    row.capReason = null;
    return row;
  }
  const citation = Object.prototype.hasOwnProperty.call(citations, key) ? citations[key] : undefined;
  row.evidence = citationText(citation) || null;
  row.capped = false;
  row.capReason = null;
  if (!row.passed) return row;
  const assessed = assessCitation(citation);
  if (!assessed.cited) {
    row.passed = false;
    row.capped = true;
    row.capReason = `${key} claims a ${row.evidenceClass} pass but ${assessed.reason}; capped at the ${EVIDENCE_FLOOR.grade} floor until evidence["${key}"] cites a receipt`;
    row.remediation = `Cite a receipt (URL, SHA, run id or file path) for ${key} in the evidence file.`;
  }
  return row;
}

function letterGrade(score) {
  return score === 10 ? 'A+' : score >= 9 ? 'A' : score >= 8 ? 'B' : score >= 7 ? 'C' : score >= 6 ? 'D' : 'F';
}

function shaMatches(live = {}) {
  const candidate = String(live.candidateBuildSha || '').trim();
  const deployed = String(live.deployedBuildSha || '').trim();
  return candidate.length >= 7 && deployed.length >= 7 && candidate === deployed;
}

function evaluateReadiness({ repo = {}, live = {} } = {}) {
  const production = live.production || {};
  const retrieval = live.retrieval || {};
  const security = live.security || {};
  const commercial = live.commercial || {};
  const citations = live.evidence && typeof live.evidence === 'object' ? live.evidence : {};

  const areas = [
    {
      id: 'landing_conversion',
      label: 'Landing page and conversion',
      checks: [
        check('visual_loop', 'Thumb visuals ship on the landing page and the learning diagrams stay served', repo.landingVisualLoop, 'repository', 'Ship the visual thumbs-to-gate loop.'),
        check('buyer_routes', 'First-party buyer routes are present', repo.landingBuyerRoutes, 'repository', 'Restore diagnostic, Pro, and sprint buyer routes.'),
        check('live_landing', 'Candidate landing page is verified live', production.landingVerified === true && shaMatches(production), 'production', 'Verify the exact candidate SHA on the live landing page.'),
      ],
    },
    {
      id: 'self_improvement',
      label: 'Self-improving control loop',
      checks: [
        check('reward_reachable', 'Feedback reward scoring is invoked by capture', repo.feedbackRewardReachable, 'repository', 'Wire reward scoring into the capture path.'),
        check('promotion_reachable', 'Reviewed failures reach promotion and pre-action retrieval', repo.feedbackPromotionReachable, 'repository', 'Connect feedback promotion to the pre-action hook.'),
        check('specific_change', 'Specific what-to-change guidance reaches prevention rules', repo.preventionChangePromoted, 'repository', 'Promote specific corrective instructions, not vague signals.'),
        check('live_feedback', 'Fresh production feedback closes the loop', production.feedbackLoopVerified === true, 'production', 'Capture one real reviewed outcome and prove its next-action effect.'),
      ],
    },
    {
      id: 'architecture_honesty',
      label: 'Judge, routing, and architecture honesty',
      checks: [
        check('honest_names', 'Judge, heuristic, neural, and enforcement stages are distinct', repo.architectureNamesHonest, 'repository', 'Document stage placement and prevent misleading model-level MoE claims.'),
        check('route_trace', 'Live traces identify the provider and routed model', production.providerTraceVerified === true, 'production', 'Attach a secret-safe live route trace.'),
      ],
    },
    {
      id: 'query_transformation',
      label: 'Query transformation, multi-query, and HyDE',
      checks: [
        check('multi_query', 'Bounded deterministic multi-query is implemented', repo.deterministicMultiQuery, 'repository', 'Implement bounded, inspectable query variants.'),
        check('hyde_contract', 'HyDE is explicit, bounded, and provenance-bearing', repo.hydeExplicitAndBounded, 'repository', 'Add an explicit caller-supplied HyDE contract and fallback.'),
        check('hyde_holdout', 'HyDE or multi-query improves a provider holdout', retrieval.queryTransformationHoldoutPassed === true, 'provider-holdout', 'Measure lift on a non-fixture provider holdout.'),
      ],
    },
    {
      id: 'reranking',
      label: 'Reranking cascade',
      checks: [
        check('production_wiring', 'BM25F, local MaxSim, and pairwise fusion run in PreToolUse', repo.rerankProductionWired, 'repository', 'Wire the documented cascade into the production caller.'),
        check('provenance', 'Heuristic and neural scores cannot masquerade as each other', repo.rerankProvenance, 'repository', 'Emit per-stage provenance and explicit fallbacks.'),
        check('golden', 'Deterministic rerank golden floors pass', repo.rerankGoldenPassed, 'deterministic-eval', 'Fix rerank golden regressions.'),
        check('neural_holdout', 'True neural pair/late-interaction holdout passes', retrieval.neuralRerankHoldoutPassed === true, 'provider-holdout', 'Run a pretrained pair scorer or token embedder on an external holdout.'),
        check('llm_failures', 'LLM rerank failure modes pass live-provider tests', retrieval.llmRerankFailureModesPassed === true, 'provider-holdout', 'Test malformed, partial, injected, timed-out, and unavailable LLM reranks.'),
      ],
    },
    {
      id: 'evaluation',
      label: 'Retrieval and answer evaluation',
      checks: [
        check('offline_suite', 'Recall, precision, MRR, nDCG, and answer proxy floors pass', repo.qualitySuitePassed, 'deterministic-eval', 'Fix the unified deterministic quality suite.'),
        check('external_cases', 'External labeled holdout has at least 100 cases', Number(retrieval.externalHoldoutCases) >= 100, 'provider-holdout', 'Label and freeze at least 100 non-fixture cases.'),
        check('judge_calibration', 'LLM judge is calibrated against human labels', retrieval.judgeCalibrationPassed === true, 'provider-holdout', 'Measure judge agreement and calibration against human-reviewed labels.'),
      ],
    },
    {
      id: 'production_controls',
      label: 'Latency, cost, and observability',
      checks: [
        check('request_envelope', 'Request trace, token, cost, and retrieval envelope exists', repo.requestEnvelope, 'repository', 'Add a request envelope.'),
        check('hard_budgets', 'Per-request and daily tier budgets fail closed', repo.hardBudgets, 'repository', 'Add hard cost and tier budgets.'),
        check('degraded_flags', 'Stale or stub retrieval is labeled degraded', repo.degradedRetrievalFlags, 'repository', 'Expose retrieval quality tiers.'),
        check('live_slo', 'Production p95 and cost SLOs pass under load', production.loadTestPassed === true && Number(production.p95LatencyMs) > 0, 'production', 'Run a production-like load test and attach p95/cost evidence.'),
        check('cache_batch', 'Live cache and batching savings are measured', production.cacheAndBatchingMeasured === true, 'production', 'Measure cache hit rate and batching cost/latency lift.'),
      ],
    },
    {
      id: 'failure_security',
      label: 'Failure modes, validation, ACL, and tenancy',
      checks: [
        check('structured', 'Structured answers and citations are validated', repo.structuredOutputValidation, 'repository', 'Validate output shape and citation relationships.'),
        check('acl_order', 'Tenant/document ACL runs before retrieval and hydration', repo.tenantAclBeforeRetrieval, 'repository', 'Enforce authorization before ranking.'),
        check('command_evasion', 'Literal command-substitution evasions are canonicalized and tested', repo.commandPositionHardening, 'repository', 'Ratchet deterministic command-position substitutions in the evasion matrix.'),
        check('penetration_test', 'Tenant isolation has external penetration evidence', security.tenantPenTestPassed === true, 'security-review', 'Run a professional tenant-isolation penetration test.'),
        check('incident_drill', 'Hallucination, stale-index, miss, and leak drills pass', security.failureDrillPassed === true, 'production', 'Run and retain production-like failure drills.'),
      ],
    },
    {
      id: 'framework_pipeline',
      label: 'Framework decision and end-to-end RAG defense',
      checks: [
        check('decision', 'Raw versus LangChain/LangGraph/LlamaIndex tradeoffs are defended', repo.rawFrameworkDecisionDefended, 'repository', 'Document the complete pipeline and framework decision.'),
        check('ratchet', 'The evidence scorecard runs in the main test chain', repo.scorecardInMainTest, 'repository', 'Wire this scorecard into the test chain.'),
      ],
    },
    {
      id: 'commercial_validation',
      label: 'Value, willingness to pay, and captured money',
      checks: [
        check('buyer_conversations', 'At least 10 target-buyer value conversations are evidenced', Number(commercial.buyerConversations) >= 10, 'commercial', 'Complete and retain 10 target-buyer value conversations.'),
        check('payment_asks', 'At least 3 exact-price payment asks are evidenced', Number(commercial.paymentAsks) >= 3, 'commercial', 'Make three exact-price payment asks to qualified buyers.'),
        check('external_payment', 'At least one non-owner external payment is reconciled', Number(commercial.externalPayments) >= 1, 'provider', 'Capture and reconcile one real external payment.'),
        check('provider_truth', 'Provider catalog and product attribution are verified', commercial.providerRevenueVerified === true, 'provider', 'Attach exact provider catalog and product-attributed revenue evidence.'),
      ],
    },
  ];

  for (const area of areas) {
    for (const row of area.checks) applyEvidenceCap(area, row, citations);
    const passed = area.checks.filter((row) => row.passed).length;
    const rawScore = Number((10 * passed / area.checks.length).toFixed(1));
    const capReasons = area.checks.filter((row) => row.capped).map((row) => row.capReason);
    area.score = capReasons.length ? Math.min(rawScore, EVIDENCE_FLOOR.score) : rawScore;
    area.capped = capReasons.length > 0;
    area.capReasons = capReasons;
    area.grade = letterGrade(area.score);
    area.status = area.score === 10 ? 'verified' : passed === 0 ? 'blocked' : 'partial';
  }

  const score = Number((areas.reduce((sum, area) => sum + area.score, 0) / areas.length).toFixed(1));
  const atTarget = areas.every((area) => area.score === 10);
  return {
    scorecardVersion: SCORECARD_VERSION,
    generatedAt: new Date().toISOString(),
    target: { score: 10, grade: 'A+' },
    atTarget,
    score,
    grade: atTarget ? 'A+' : letterGrade(score),
    evidenceFloor: { ...EVIDENCE_FLOOR },
    areas,
    capped: areas.flatMap((area) => area.capReasons),
    blockers: areas.flatMap((area) => area.checks
      .filter((row) => !row.passed)
      .map((row) => ({
        area: area.id,
        check: row.id,
        evidenceClass: row.evidenceClass,
        remediation: row.remediation,
        capReason: row.capReason,
      }))),
  };
}

function formatMarkdown(report) {
  const lines = [
    '# ThumbGate A+ evidence scorecard',
    '',
    `Overall: **${report.score}/10 (${report.grade})**`,
    `Target verified: **${report.atTarget ? 'YES' : 'NO'}**`,
    '',
    '| Area | Score | Grade | Status |',
    '|---|---:|:---:|---|',
    ...report.areas.map((area) => `| ${area.label} | ${area.score}/10 | ${area.grade} | ${area.status}${area.capped ? ' (evidence cap)' : ''} |`),
    '',
    ...(report.capped && report.capped.length
      ? [
        `## Evidence caps (floor ${report.evidenceFloor.score}/10, ${report.evidenceFloor.grade})`,
        '',
        ...report.capped.map((reason) => `- CAPPED: ${reason}`),
        '',
      ]
      : []),
    '## Remaining evidence blockers',
    '',
    ...(report.blockers.length
      ? report.blockers.map((row) => `- **${row.area}/${row.check}** (${row.evidenceClass}): ${row.remediation}${row.capReason ? ` [capped: ${row.capReason}]` : ''}`)
      : ['- None. Every repository, production, provider, security, and commercial check is verified.']),
    '',
  ];
  return lines.join('\n');
}

function loadLiveEvidence(argv) {
  const index = argv.indexOf('--evidence');
  if (index === -1 || !argv[index + 1]) return {};
  return JSON.parse(fs.readFileSync(path.resolve(argv[index + 1]), 'utf8'));
}

function main() {
  const live = loadLiveEvidence(process.argv.slice(2));
  const repo = collectRepositoryEvidence();
  const report = evaluateReadiness({ repo, live });
  process.stdout.write(process.argv.includes('--json')
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${formatMarkdown(report)}\n`);
  if (process.argv.includes('--require-a-plus') && !report.atTarget) process.exitCode = 1;
}

function isCliEntrypoint(argv = process.argv) {
  return Boolean(argv[1]) && path.resolve(argv[1]) === path.resolve(__filename);
}

if (isCliEntrypoint()) main();

module.exports = {
  SCORECARD_VERSION,
  EVIDENCE_FLOOR,
  assessCitation,
  collectRepositoryEvidence,
  evaluateReadiness,
  formatMarkdown,
  isCliEntrypoint,
};
