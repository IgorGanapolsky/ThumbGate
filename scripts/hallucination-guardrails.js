'use strict';
/**
 * Hallucination guardrails — Anthropic reduce-hallucinations guidance applied.
 * Source: platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-hallucinations
 * Extends ThumbGate Verified/Reported/Expected with Unknown ("I don't know"
 * is always a passing answer), quote-first grounding, cite-or-retract,
 * chain-of-thought review flag, best-of-N inconsistency, iterative
 * refinement, and external-knowledge restriction.
 */
const TIERS = Object.freeze(['Verified', 'Reported', 'Expected', 'Unknown']);
const UNKNOWN_RE = /\b(i don'?t know|unknown|not checked|can'?t verify|cannot verify|unverified)\b/i;
const HEDGE_RE = /\b(should|expected|likely|probably|may|might|forecast|estimate)\b/i;
const FACTUAL_RE = /(\$[\d,]+|\b\d+(\.\d+)?%|\b\d{2,}\b|\b(deployed|shipped|live|merged|published|passed|revenue|paid|done)\b)/i;

function isUnknown(text) { return UNKNOWN_RE.test(String(text || '')); }

/** One claim: {text, tier, citations?:[{source,quote}], attribution?} */
function checkClaim(claim = {}, opts = {}) {
  const text = String(claim.text || '');
  const issues = [];
  if (isUnknown(text) || claim.tier === 'Unknown') return { ok: true, tier: 'Unknown', issues }; // allowed, never penalized
  if (!TIERS.includes(claim.tier)) issues.push('evidence-tier-required');
  const cites = Array.isArray(claim.citations) ? claim.citations.filter((c) => c && c.source) : [];
  if (claim.tier === 'Verified' && cites.length === 0) issues.push('verified-requires-citation');
  if (claim.tier === 'Reported' && !claim.attribution && cites.length === 0) issues.push('reported-requires-attribution');
  if (claim.tier === 'Expected' && !HEDGE_RE.test(text)) issues.push('expected-must-hedge');
  if (!claim.tier && FACTUAL_RE.test(text)) issues.push('factual-claim-untiered');
  if (opts.externalKnowledgeRestricted && cites.length === 0 && FACTUAL_RE.test(text)) issues.push('external-knowledge-restricted: cite provided docs only');
  if (opts.longDocument && claim.tier === 'Verified' && !cites.some((c) => c.quote)) issues.push('quote-first: extract verbatim quote before claiming');
  return { ok: issues.length === 0, tier: claim.tier || null, issues, retract: issues.includes('verified-requires-citation') };
}

function checkClaims(claims, opts) {
  const results = (claims || []).map((c) => ({ claim: c, ...checkClaim(c, opts) }));
  return { ok: results.every((r) => r.ok), results, retract: results.filter((r) => r.retract).map((r) => r.claim.text) };
}

/** Verify-with-citations: quote must literally appear in its source, else retract. */
function verifyWithCitations(claims, sources = {}) {
  return (claims || []).map((c) => {
    if (isUnknown(c.text)) return { text: c.text, status: 'unknown-allowed' };
    const supported = (c.citations || []).some((cite) =>
      cite.quote && String(sources[cite.source] || '').includes(cite.quote));
    return { text: c.text, status: supported ? 'supported' : 'retract' };
  });
}

/** Best-of-N: numeric/factual tokens that disagree across runs flag hallucination risk. */
function bestOfN(outputs) {
  const sets = (outputs || []).map((o) => new Set(String(o).match(/\$[\d,]+|\d+(\.\d+)?%/g) || []));
  const all = new Set(sets.flatMap((s) => [...s]));
  const inconsistent = [...all].filter((t) => !sets.every((s) => s.has(t)));
  return { runs: sets.length, consistent: inconsistent.length === 0, inconsistent };
}

/** Prompt block implementing the doc; CoT = review summarized thinking when wrong. */
function guardrailPrompt({ longDocument = false, restricted = false } = {}) {
  return [
    'You may say "I don\'t know" / Unknown — never guess to fill a gap.',
    'Label every factual claim Verified (direct tool/source), Reported (attribute who), Expected (hedge), or Unknown.',
    longDocument ? 'Long document: extract word-for-word quotes first, then answer from those quotes.' : null,
    'Cite a source (and quote where possible) for each Verified claim; if no supporting quote exists, retract the claim.',
    restricted ? 'Use only the provided documents, not general knowledge.' : null,
    'High-stakes: verify iteratively and cross-check best-of-N; review summarized thinking when an answer looks wrong.',
  ].filter(Boolean).join('\n');
}

module.exports = { TIERS, isUnknown, checkClaim, checkClaims, verifyWithCitations, bestOfN, guardrailPrompt };
