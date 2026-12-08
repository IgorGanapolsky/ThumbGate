'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const claims = require('../scripts/claims');
const { loadFacts, bannedClaimHits } = require('../scripts/product-facts');

const facts = loadFacts();
const term = (id) => facts.terms.find((t) => t.id === id).meaning;
const read = (rel) => { try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { return null; } };

test('CLI warn-vs-deny words equal the product-facts terms', () => {
  assert.equal(claims.WARNING_MEANING, term('warning'));
  assert.equal(claims.DENIED_MEANING, term('denied'));
  assert.equal(claims.STRICT_MEANING, term('strict'));
});

test('the Pro rules claim and the free cap equal the product facts', () => {
  assert.ok(facts.proOnly[0].startsWith(claims.PRO_RULES_CLAIM), facts.proOnly[0]);
  assert.match(facts.proOnly[0], new RegExp(`free keeps ${claims.freeRuleCap()}\\)`));
});

test('quickstart output shows the saved mode and the facts words, with no sync or "cannot repeat" claim', () => {
  const text = claims.savedModeLines('block').join('\n');
  assert.match(text, /Saved mode: deny/);
  assert.ok(text.includes(claims.WARNING_MEANING) && text.includes(claims.STRICT_MEANING));
  assert.match(claims.savedModeLines('warn')[0], /Saved mode: warn/);
  assert.doesNotMatch(text, /cannot repeat|synced|whole team/i);
});

test('CLI sources make no claim the product facts ban', () => {
  const surfaces = ['scripts/activation-quickstart.js', 'scripts/first-block-upsell.js', 'scripts/claims.js', 'scripts/rate-limiter.js'];
  for (const rel of surfaces) assert.ok(facts.bannedClaimSurfaces.includes(rel), `${rel} must be a banned-claim surface`);
  assert.deepEqual(bannedClaimHits(facts, read), []);
});

test('a drifted claim in a CLI source is caught', () => {
  const drifted = { ...facts, bannedClaimSurfaces: ['scripts/activation-quickstart.js'] };
  const fake = () => "out('Verdict: BLOCKED — the agent cannot repeat this mistake.'); out('so the block follows your whole team');";
  const hits = bannedClaimHits(drifted, fake);
  assert.ok(hits.some((h) => /cannot repeat/.test(h.match)));
  assert.ok(hits.some((h) => /whole team/.test(h.match)));
});
