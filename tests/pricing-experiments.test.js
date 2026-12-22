'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CANONICAL_PRICING, FEATURE_VALUE_MATRIX, PRICING_EXPERIMENTS,
  recommendValueMetric, classifyFeature, fourTsCheck, revenueMath, evaluatePilotRoi,
} = require('../scripts/pricing-experiments');

test('canonical pricing locked, block never billed', () => {
  assert.equal(CANONICAL_PRICING.pro.monthlyUsd, 19);
  assert.equal(CANONICAL_PRICING.pro.annualUsd, 149);
  assert.equal(CANONICAL_PRICING.team.perUserMonthlyUsd, 24);
  assert.equal(CANONICAL_PRICING.team.minSeats, 2);
  assert.equal(CANONICAL_PRICING.pilot.publicPrice, false);
  assert.equal(CANONICAL_PRICING.perBlockBilling, false);
  assert.equal(CANONICAL_PRICING.catastrophicDeniesFree, true);
});

test('value metric: ThumbGate profile -> hybrid seat plus capacity', () => {
  assert.equal(recommendValueMetric({ autonomy: 0.9, attribution: 0.5, predictability: 0.3 }),
    'hybrid-seat-plus-capacity');
  assert.equal(recommendValueMetric({ autonomy: 0.9, attribution: 0.9, predictability: 0.9 }),
    'outcome-candidate');
  assert.throws(() => recommendValueMetric({ autonomy: 2, attribution: 0, predictability: 0 }));
});

test('Schematic 2x2 quadrants', () => {
  assert.equal(classifyFeature({ usage: 0.9, perceivedValue: 0.9 }), 'leader');
  assert.equal(classifyFeature({ usage: 0.9, perceivedValue: 0.1 }), 'filler');
  assert.equal(classifyFeature({ usage: 0.1, perceivedValue: 0.9 }), 'add-on');
  assert.equal(classifyFeature({ usage: 0.1, perceivedValue: 0.1 }), 'detractor');
  const credits = FEATURE_VALUE_MATRIX.find((f) => f.feature.includes('credits'));
  assert.equal(credits.quadrant, 'detractor');
  assert.equal(credits.tier, 'never');
  assert.ok(FEATURE_VALUE_MATRIX.every((f) => f.evidence === 'estimate-unmeasured'));
});

test('every experiment passes Schematic 4 Ts', () => {
  for (const exp of PRICING_EXPERIMENTS) {
    assert.equal(fourTsCheck(exp).pass, true, exp.id);
    assert.equal(exp.perBlockBilling, false);
  }
});

test('$100M math is honest arithmetic', () => {
  const m = revenueMath(100_000_000);
  assert.equal(m.proSubscribersNeeded, Math.ceil(100_000_000 / 228));
  assert.equal(m.teamSeatsNeeded, Math.ceil(100_000_000 / 288));
  assert.equal(m.teamAccountsAt50Seats, 6945);
  assert.equal(m.label, 'hypothetical-arithmetic-not-forecast');
  assert.equal(m.milestones[0].proSubscribers, Math.ceil(10_000 / 19));
});

test('pilot ROI never invents customer cost', () => {
  assert.equal(evaluatePilotRoi({
    preventedRepeats: 50, customerCostPerIncidentUsd: null,
    falsePositiveRate: 0.01, criteria: { minPreventedRepeats: 10, maxFalsePositiveRate: 0.05 },
  }).status, 'unknown');
  const r = evaluatePilotRoi({
    preventedRepeats: 50, customerCostPerIncidentUsd: 200,
    falsePositiveRate: 0.01, criteria: { minPreventedRepeats: 10, maxFalsePositiveRate: 0.05 },
  });
  assert.equal(r.status, 'criteria-met');
  assert.equal(r.grossValueUsd, 10_000);
});
