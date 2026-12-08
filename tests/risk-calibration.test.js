'use strict';
// Field report, 8 Dec 2026: "High-risk tags like anti-babysitting show 14 out of 14, which suggests the risk model flags
// nearly everything" (89% of examples labelled high-risk). A bucket is flagged only when clearly worse than the base rate.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPatternSummary } = require('../scripts/risk-scorer');

const row = (risk, tags) => ({ targetRisk: risk, targetTags: tags, domain: 'general' });

test('when nearly every example is high-risk nothing is flagged and the model says it is uninformative', () => {
  const rows = [];
  for (let i = 0; i < 14; i += 1) rows.push(row(1, ['anti-babysitting']));
  for (let i = 0; i < 75; i += 1) rows.push(row(1, [`tag-${i % 9}`]));
  for (let i = 0; i < 11; i += 1) rows.push(row(0, ['verify']));
  const s = buildPatternSummary(rows);
  assert.equal(s.calibration, 'uninformative');
  assert.ok(s.baseRate >= 0.85);
  assert.deepEqual(s.tags, []);
  assert.deepEqual(s.domains, []);
});

test('with a mixed base rate a tag is flagged only when clearly above it, with enough events', () => {
  const rows = [];
  for (let i = 0; i < 12; i += 1) rows.push(row(1, ['force-push']));
  for (let i = 0; i < 2; i += 1) rows.push(row(0, ['force-push']));
  for (let i = 0; i < 4; i += 1) rows.push(row(1, ['rare-tag']));
  for (let i = 0; i < 60; i += 1) rows.push(row(i % 5 === 0 ? 1 : 0, ['docs']));
  const s = buildPatternSummary(rows);
  assert.equal(s.calibration, 'informative');
  assert.deepEqual(s.tags.map((t) => t.key), ['force-push']);
  assert.ok(s.tags[0].lift >= 0.15);
  assert.ok(!s.tags.some((t) => t.key === 'rare-tag'), 'four events are too few to flag');
  assert.ok(!s.tags.some((t) => t.key === 'docs'), 'a tag at the base rate is not flagged');
});

test('a risk model saved before calibration is recalibrated when summarised', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const scorer = require('../scripts/risk-scorer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-risk-legacy-'));
  const rows = [];
  for (let i = 0; i < 16; i += 1) rows.push({ targetRisk: 1, label: 1, tags: ['anti-babysitting'], domain: 'general', skill: 's', features: {} });
  for (let i = 0; i < 2; i += 1) rows.push({ targetRisk: 0, label: 0, tags: ['other'], domain: 'general', skill: 's', features: {} });
  fs.writeFileSync(scorer.sequencePathFor(dir), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const legacy = { exampleCount: rows.length, baseRate: 0.89, metrics: { mode: 'x', trainingAccuracy: 1 }, patterns: { tags: [{ key: 'anti-babysitting', total: 14, risk: 1 }], domains: [], skills: [] } };
  fs.writeFileSync(scorer.modelPathFor(dir), JSON.stringify(legacy));
  const summary = scorer.getRiskSummary(dir);
  assert.equal(summary.calibration, 'uninformative');
  assert.equal(summary.highRiskTags.length, 0);
});
