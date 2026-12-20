const assert = require('assert');
const { checkClaim, checkClaims, verifyWithCitations, bestOfN, guardrailPrompt } = require('../scripts/hallucination-guardrails');
// Unknown always allowed, no citation needed
assert.ok(checkClaim({ text: "I don't know", tier: 'Unknown' }).ok);
assert.ok(checkClaim({ text: 'Revenue not checked' }).ok);
// Verified requires citation, else retract
const v = checkClaim({ text: 'Deployed v1.2.3', tier: 'Verified' });
assert.ok(!v.ok && v.retract && v.issues.includes('verified-requires-citation'));
assert.ok(checkClaim({ text: 'Deployed v1.2.3', tier: 'Verified', citations: [{ source: 'health', quote: 'v1.2.3' }] }).ok);
// Reported needs attribution; Expected must hedge; untiered factual flagged
assert.ok(!checkClaim({ text: '0 paid orders', tier: 'Reported' }).ok);
assert.ok(checkClaim({ text: '0 paid orders', tier: 'Reported', attribution: 'scorecard sweep' }).ok);
assert.ok(!checkClaim({ text: 'It will ship Tuesday', tier: 'Expected' }).ok);
assert.ok(checkClaim({ text: 'It should ship Tuesday', tier: 'Expected' }).ok);
assert.ok(checkClaim({ text: 'Revenue was $500' }).issues.includes('evidence-tier-required'));
// Quote-first + external restriction
assert.ok(!checkClaim({ text: 'Clause says X', tier: 'Verified', citations: [{ source: 'doc' }] }, { longDocument: true }).ok);
assert.ok(!checkClaim({ text: 'Revenue $500', tier: 'Reported', attribution: 'blog' }, { externalKnowledgeRestricted: true }).ok);
// Cite-or-retract against source text
const ver = verifyWithCitations(
  [{ text: 'a', citations: [{ source: 's', quote: 'exact words' }] }, { text: 'b', citations: [{ source: 's', quote: 'invented' }] }, { text: 'unknown' }],
  { s: 'the exact words here' });
assert.deepEqual(ver.map((r) => r.status), ['supported', 'retract', 'unknown-allowed']);
// Best-of-N inconsistency
assert.ok(bestOfN(['paid $19, 50%', 'paid $19, 50%']).consistent);
assert.ok(!bestOfN(['paid $19', 'paid $29']).consistent);
// Batch + prompt
assert.ok(!checkClaims([{ text: 'done', tier: 'Verified' }]).ok);
assert.ok(guardrailPrompt({ longDocument: true, restricted: true }).includes("I don't know"));
console.log('hallucination-guardrails: 8/8');
