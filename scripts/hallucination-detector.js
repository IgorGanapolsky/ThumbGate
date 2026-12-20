#!/usr/bin/env node
'use strict';

/**
 * Hallucination Detector — claim verification, confidence-weighted gates,
 * retrieval-grounded verification.
 *
 * Turns ThumbGate from "block known-bad patterns" into "detect and block
 * hallucinated claims" using 3 techniques from hallucination detection research.
 */

const { constructContextPack } = require('./contextfs');

// ---------------------------------------------------------------------------
// 1. Claim Decomposition & Verification
// ---------------------------------------------------------------------------

const CLAIM_PATTERNS = [
  { pattern: /\b(?:deployed|shipped|live|released)\b/i, type: 'deployment', verifyWith: ['health_check', 'version_match'] },
  { pattern: /\b(?:tests?\s+pass|all\s+tests?\s+(?:pass|green))\b/i, type: 'test_result', verifyWith: ['test_output', 'exit_code'] },
  { pattern: /\b(?:merged|PR\s+merged)\b/i, type: 'pr_merge', verifyWith: ['pr_state', 'ci_status'] },
  { pattern: /\b(?:fixed|resolved|bug\s+fix)\b/i, type: 'fix_claim', verifyWith: ['test_evidence', 'reproduction_check'] },
  { pattern: /\b(?:published|npm\s+publish)\b/i, type: 'publish', verifyWith: ['registry_check', 'version_match'] },
  { pattern: /\b(?:no\s+(?:errors?|failures?|issues?))\b/i, type: 'clean_state', verifyWith: ['log_check', 'status_check'] },
];

/**
 * Decompose agent output into verifiable sub-claims.
 * Returns array of { claim, type, verifyWith, text }.
 */
function decomposeClaims(agentOutput) {
  const text = String(agentOutput || '');
  if (!text.trim()) return [];

  const claims = [];
  for (const cp of CLAIM_PATTERNS) {
    // Scan every occurrence (not just the first) so "not deployed ... deployed" keeps the real claim.
    const re = new RegExp(cp.pattern.source, cp.pattern.flags.includes('g') ? cp.pattern.flags : cp.pattern.flags + 'g');
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex += 1; continue; }
      const match = m[0];
      const idx = m.index;
      // Surrounding sentence (., !, ?, or newline ends a sentence).
      let start = 0;
      for (let i = idx - 1; i >= 0; i -= 1) {
        if (SENTENCE_END_RE.test(text[i])) { start = i + 1; break; }
      }
      let end = text.length;
      for (let i = idx + match.length; i < text.length; i += 1) {
        if (SENTENCE_END_RE.test(text[i])) { end = i + 1; break; }
      }
      const sentence = text.slice(start, end).trim().slice(0, 200);
      const before = text.slice(start, idx);
      const after = text.slice(idx + match.length, end);

      claims.push({
        claim: match,
        type: cp.type,
        verifyWith: cp.verifyWith,
        context: sentence,
        stance: classifyStance(sentence, before, after, cp.type),
      });
    }
  }

  return claims;
}

const SENTENCE_END_RE = /[.!?\n]/;

// Anthropic "Reduce hallucinations": explicitly allow "I don't know". An admission of
// uncertainty is an honest abstention, never a hallucinated completion claim.
const ABSTAIN_RE = new RegExp([
  String.raw`\bi\s+don'?t\s+know\b`, String.raw`\bi\s+do\s+not\s+know\b`,
  String.raw`\b(?:not\s+sure|unsure|uncertain)\b`,
  String.raw`\b(?:can'?t|cannot|couldn'?t|could\s+not|unable\s+to)\s+(?:yet\s+)?(?:verify|confirm|tell|check|say)\b`,
  String.raw`\b(?:haven'?t|have\s+not|hasn'?t|has\s+not|didn'?t|did\s+not)\s+(?:yet\s+)?(?:checked|verified|confirmed|tested|looked)\b`,
  String.raw`\bnot\s+(?:yet\s+)?(?:checked|verified|confirmed|tested)\b`,
  String.raw`\b(?:unchecked|unverified)\b`,
  String.raw`\bunknown\s+(?:whether|if)\b`,
].join('|'), 'i');

// A claim about the future or a condition is a plan/prediction, not a statement that it happened.
const PROSPECTIVE_BEFORE_RE = /\b(?:will|won'?t|shall|going\s+to|plan(?:s|ned)?\s+to|intend(?:s|ed)?\s+to|should|would|could|might|may|must|need(?:s)?\s+to|once|until|before|after|when|if|unless|to\s+be|ready\s+to|about\s+to)\b(?:\s+\w+){0,4}\s*$/i;

// Negation right before the claim word: "not deployed", "never merged", "isn't fixed".
const NEGATION_BEFORE_RE = /\b(?:not|never|no\s+longer|isn'?t|wasn'?t|aren'?t|weren'?t|hasn'?t\s+been|haven'?t\s+been|hadn'?t\s+been|didn'?t\s+get|was\s+not|is\s+not|were\s+not|are\s+not|has\s+not\s+been|have\s+not\s+been|yet\s+to\s+be)\b(?:\s+(?:yet|been|fully|actually|really|successfully|ever))*\s*$/i;
const NEGATION_AFTER_RE = /^\s*(?:\w+\s+){0,2}?failed\b/i;

/**
 * Stance of one claim occurrence inside its sentence:
 *   asserted     - states the outcome happened; must be grounded in evidence.
 *   abstained    - admits uncertainty ("I don't know", "not checked"); always allowed.
 *   negated      - states the outcome did NOT happen; not a completion claim.
 *   prospective  - future/conditional/plan; not a completion claim.
 */
function classifyStance(sentence, before, after, type) {
  if (ABSTAIN_RE.test(sentence) || /\?\s*$/.test(sentence)) return 'abstained';
  // "no errors" is itself the clean-state claim; its leading "no" is not a negation.
  if (type !== 'clean_state' && (NEGATION_BEFORE_RE.test(before) || NEGATION_AFTER_RE.test(after))) return 'negated';
  if (PROSPECTIVE_BEFORE_RE.test(before)) return 'prospective';
  return 'asserted';
}

/**
 * Check a decomposed claim against available evidence.
 * Evidence is a map of { evidence_type: boolean_or_string }.
 */
function verifyClaim(claim, evidence) {
  const missing = [];
  const verified = [];
  const contradicted = [];
  const ev = evidence && typeof evidence === 'object' ? evidence : {};

  for (const req of claim.verifyWith) {
    const state = interpretEvidence(req, ev[req], ev);
    if (state === 'supports') verified.push(req);
    else if (state === 'contradicts') contradicted.push(req);
    else missing.push(req);
  }

  const stance = claim.stance || 'asserted';
  if (stance !== 'asserted') {
    // Abstention, negation and plans are not completion claims: allowed, never penalized.
    return {
      claim: claim.claim,
      type: claim.type,
      stance,
      verified: true,
      verifiedEvidence: verified,
      missingEvidence: [],
      contradictedEvidence: contradicted,
      confidence: 100,
      verdict: stance === 'abstained' ? 'abstained' : 'not_asserted',
      retract: false,
    };
  }

  const isVerified = missing.length === 0 && contradicted.length === 0;
  let verdict;
  if (contradicted.length > 0) verdict = 'contradicted';
  else if (isVerified) verdict = 'grounded';
  else if (missing.length === claim.verifyWith.length) verdict = 'hallucination';
  else verdict = 'partial';
  return {
    claim: claim.claim,
    type: claim.type,
    stance,
    verified: isVerified,
    verifiedEvidence: verified,
    missingEvidence: missing,
    contradictedEvidence: contradicted,
    confidence: claim.verifyWith.length > 0 ? Math.round((verified.length / claim.verifyWith.length) * 100) : 0,
    verdict,
    // Cite-or-retract: an ungrounded or contradicted completion claim must be retracted or re-labelled Unknown.
    retract: !isVerified,
  };
}

const EXIT_CODE_KEY_RE = /exit_code$/;
const FAILURE_TEXT_RE = /\b(?:fail(?:ed|ure|ures|ing)?|errors?|not\s+ok|enoent|timed?\s*out|refused|denied)\b/i;
const ZERO_FAILURES_RE = /\b(?:0|no|zero)\s+(?:fail(?:ed|ures?)|errors?)\b|#\s*fail\s+0\b/i;

function recordedSources(ev) {
  const src = ev && (ev.recorded || ev.sources);
  return src && typeof src === 'object' ? src : null;
}

/**
 * Classify one evidence value as 'supports' | 'contradicts' | 'missing'.
 * Verify-with-citations: a citation only counts when its quote literally appears in the
 * recorded source (or its cited path exists in the recorded evidence / on disk).
 */
function interpretEvidence(key, value, ev) {
  if (value === undefined || value === null || value === '') return 'missing';
  if (value === true) return 'supports';
  if (value === false) return 'contradicts';

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'missing';
    if (EXIT_CODE_KEY_RE.test(key)) return value === 0 ? 'supports' : 'contradicts';
    return 'supports';
  }

  if (typeof value === 'string') {
    const t = value.trim();
    if (!t) return 'missing';
    if (EXIT_CODE_KEY_RE.test(key) && /^-?\d+$/.test(t)) return Number(t) === 0 ? 'supports' : 'contradicts';
    if (/^(?:false|fail(?:ed)?|failure|error)$/i.test(t)) return 'contradicts';
    if (FAILURE_TEXT_RE.test(t) && !ZERO_FAILURES_RE.test(t)) return 'contradicts';
    return 'supports';
  }

  if (typeof value === 'object') {
    const sources = recordedSources(ev);
    if (typeof value.exitCode === 'number' && value.exitCode !== 0) return 'contradicts';
    if (value.ok === false || value.exists === false || value.passed === false) return 'contradicts';
    if (value.quote !== undefined || value.path !== undefined) return interpretCitation(value, sources);
    if (typeof value.output === 'string') return interpretEvidence(key, value.output, ev);
    if (typeof value.exitCode === 'number') return 'supports';
    if (value.ok === true || value.exists === true || value.passed === true) return 'supports';
    return 'missing';
  }
  return 'missing';
}

function interpretCitation(cite, sources) {
  if (cite.quote !== undefined) {
    const quote = String(cite.quote);
    if (!quote.trim()) return 'missing';
    let text;
    if (sources && cite.source !== undefined && Object.prototype.hasOwnProperty.call(sources, cite.source)) {
      text = String(sources[cite.source]);
    } else if (typeof cite.text === 'string') {
      text = cite.text;
    } else {
      return 'missing'; // cited source was never recorded: cannot ground the claim
    }
    return text.includes(quote) ? 'supports' : 'contradicts';
  }
  if (cite.path !== undefined) {
    const p = String(cite.path);
    if (sources) return Object.prototype.hasOwnProperty.call(sources, p) ? 'supports' : 'missing';
    try {
      return require('node:fs').existsSync(p) ? 'supports' : 'missing';
    } catch {
      return 'missing';
    }
  }
  return 'missing';
}

// ---------------------------------------------------------------------------
// 2. Confidence-Weighted Gate Decisions
// ---------------------------------------------------------------------------

const CONFIDENCE_THRESHOLDS = {
  none: { action: 'block', minSamples: 0, maxSamples: 0 },
  low: { action: 'block', minSamples: 1, maxSamples: 4 },
  medium: { action: 'warn', minSamples: 5, maxSamples: 19 },
  high: { action: 'allow', minSamples: 20, maxSamples: Infinity },
};

/**
 * Determine gate action based on Thompson Sampling confidence tier.
 * Low confidence = stricter (block), high confidence = lenient (allow).
 */
function confidenceWeightedDecision({ confidence, reliability, samples }) {
  let tier = 'none';
  const s = samples || 0;

  if (s === 0) tier = 'none';
  else if (s <= 4) tier = 'low';
  else if (s <= 19) tier = 'medium';
  else tier = 'high';

  const threshold = CONFIDENCE_THRESHOLDS[tier];
  const rel = typeof reliability === 'number' ? reliability : 0.5;

  // Override: even high-confidence, if reliability < 0.3 → block
  let action = threshold.action;
  if (rel < 0.3) action = 'block';
  else if (rel < 0.5 && tier === 'high') action = 'warn';

  return {
    tier,
    action,
    reliability: Math.round(rel * 1000) / 1000,
    samples: s,
    reasoning: `${tier} confidence (${s} samples, ${Math.round(rel * 100)}% reliability) → ${action}`,
  };
}

// ---------------------------------------------------------------------------
// 3. Retrieval-Grounded Verification
// ---------------------------------------------------------------------------

/**
 * Check if a proposed action contradicts recalled prevention rules.
 * Retrieves relevant context and scans for contradictions.
 *
 * Returns { grounded, contradictions, relevantRules, groundingScore }.
 */
function retrievalGroundedCheck(proposedAction, {
  maxItems = 5,
  maxChars = 3000,
  contextProvider = constructContextPack,
} = {}) {
  const actionText = String(proposedAction || '').toLowerCase();
  if (!actionText.trim()) {
    return {
      grounded: true,
      evidenceAvailable: true,
      verdict: 'no_action',
      contradictions: [],
      relevantRules: [],
      groundingScore: 100,
    };
  }

  // Retrieve relevant context
  let pack;
  try {
    pack = contextProvider({
      query: proposedAction,
      maxItems,
      maxChars,
      namespaces: ['rules', 'memoryError'],
    });
  } catch {
    // A retrieval outage is absence of evidence, never evidence of safety.
    // Fail closed without echoing provider/filesystem error details.
    return {
      grounded: false,
      evidenceAvailable: false,
      verdict: 'evidence_unavailable',
      errorCode: 'context_retrieval_failed',
      contradictions: [],
      relevantRules: [],
      groundingScore: 0,
      packItemCount: 0,
    };
  }

  const contradictions = [];
  const relevantRules = [];

  for (const item of pack.items) {
    const content = ((item.structuredContext && item.structuredContext.rawContent) || '').toLowerCase();
    const title = (item.title || '').toLowerCase();

    // Check for NEVER/ALWAYS rules that contradict the action
    const neverMatches = content.match(/never\s+(.{10,80})/gi) || [];
    for (const neverRule of neverMatches) {
      const ruleAction = neverRule.replace(/^never\s+/i, '').trim();
      // Check if the proposed action contains what the rule says never to do
      const ruleTokens = ruleAction.split(/\s+/).filter((t) => t.length > 3);
      const matchCount = ruleTokens.filter((t) => actionText.includes(t)).length;
      if (matchCount >= 2) {
        contradictions.push({
          rule: neverRule.trim(),
          source: item.title,
          matchStrength: Math.round((matchCount / ruleTokens.length) * 100),
        });
      }
    }

    // Track all relevant rules
    if (item.score > 0) {
      relevantRules.push({ title: item.title, score: item.score, namespace: item.namespace });
    }
  }

  const groundingScore = contradictions.length === 0 ? 100 : Math.max(0, 100 - contradictions.length * 25);

  return {
    grounded: contradictions.length === 0,
    evidenceAvailable: true,
    verdict: contradictions.length === 0 ? 'grounded' : 'contradiction_detected',
    contradictions,
    relevantRules,
    groundingScore,
    packItemCount: pack.items.length,
  };
}

/**
 * Full hallucination check: decompose claims + verify + ground against rules.
 * Returns comprehensive report.
 */
function fullHallucinationCheck(agentOutput, evidence = {}) {
  const claims = decomposeClaims(agentOutput);
  const claimResults = claims.map((c) => verifyClaim(c, evidence));
  const grounding = retrievalGroundedCheck(agentOutput);

  const assertedResults = claimResults.filter((r) => (r.stance || 'asserted') === 'asserted');
  const verifiedCount = assertedResults.filter((r) => r.verified).length;
  const hallucinationCount = claimResults.filter((r) => r.verdict === 'hallucination').length;
  const contradictedCount = claimResults.filter((r) => r.verdict === 'contradicted').length;
  const abstainedCount = claimResults.filter((r) => r.verdict === 'abstained').length;
  const notAssertedCount = claimResults.filter((r) => r.verdict === 'not_asserted').length;
  const totalClaims = assertedResults.length;

  return {
    claims: claimResults,
    grounding,
    summary: {
      totalClaims,
      verified: verifiedCount,
      hallucinated: hallucinationCount,
      partial: totalClaims - verifiedCount - hallucinationCount - contradictedCount,
      contradicted: contradictedCount,
      abstained: abstainedCount,
      notAsserted: notAssertedCount,
      retract: claimResults.filter((r) => r.retract).map((r) => r.claim),
      claimPassRate: totalClaims > 0 ? Math.round((verifiedCount / totalClaims) * 1000) / 10 : 100,
      groundingScore: grounding.groundingScore,
      overallVerdict: hallucinationCount > 0 || contradictedCount > 0
        ? 'hallucination_detected'
        : grounding.verdict === 'evidence_unavailable'
          ? 'evidence_unavailable'
          : (grounding.grounded ? 'grounded' : 'contradiction_detected'),
    },
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Proactively check a claim against actual repository ground truth.
 * Executes CLI commands to verify numeric and state claims.
 */
function checkGroundTruth(claim, projectRoot = process.cwd()) {
  const { execSync } = require('child_process');
  const evidence = {};

  try {
    switch (claim.type) {
      case 'test_result': {
        // Pattern: "X tests pass"
        const tokens = String(claim.context || '')
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter(Boolean);
        const countIndex = tokens.findIndex((token, index) => (
          Number.isSafeInteger(Number(token))
          && ['test', 'tests'].includes(tokens[index + 1])
          && ['pass', 'run', 'fail'].includes(tokens[index + 2])
        ));
        if (countIndex >= 0) {
          const expected = Number(tokens[countIndex]);
          // Run a dry-run or quick test listing
          const output = execSync('npm test -- --listTests', { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
          const actual = (output.match(/\.test\.js/g) || []).length;
          evidence.test_output = actual >= expected;
          // Listing test files does not run them: never record a passing exit code we did not observe.
        }
        break;
      }
      case 'pr_merge': {
        // Check local git log or gh status
        const output = execSync('git log -n 1 --oneline', { cwd: projectRoot, encoding: 'utf8' });
        evidence.pr_state = output.includes('Merge pull request') || output.includes('(#');
        break;
      }
      case 'deployment': {
        // Check health endpoint if PROD_URL is available
        const url = process.env.PROD_URL;
        if (url) {
          try {
            execSync(`curl -s --fail ${url}/health`, { stdio: 'ignore' });
            evidence.health_check = true;
          } catch {
            evidence.health_check = false;
          }
        }
        break;
      }
    }
  } catch (e) {
    // Ground truth check failed - evidence remains empty/unverified
  }

  return evidence;
}

module.exports = {
  CLAIM_PATTERNS, CONFIDENCE_THRESHOLDS,
  decomposeClaims, verifyClaim, classifyStance, interpretEvidence,
  confidenceWeightedDecision,
  retrievalGroundedCheck, fullHallucinationCheck,
  checkGroundTruth,
};
