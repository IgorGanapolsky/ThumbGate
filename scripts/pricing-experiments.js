'use strict';
/**
 * Pricing experiments harness — steals applied 2026-12-21.
 * Sources (Igor-supplied): Pricingio SaaS models 2026, Chargebee AI-agent
 * pricing playbook, Schematic pricing playbook, NFX AI pricing innovation.
 *
 * Guardrails (canonical, Igor-locked — this module NEVER changes prices):
 *  Free $0 / Pro $19/mo or $149/yr / Team $24/user/mo (2-seat min).
 *  Pilot $2,500 / 14-day / request-only (Entire-only, never public template).
 *  A block is never billed. Catastrophic + secret denies stay free.
 *  Outcome data is REPORTED for ROI proof, never invoiced per incident:
 *  per-block billing is perverse (pay more when the agent is worse),
 *  attribution-disputed, and bill-shock prone.
 */

const CANONICAL_PRICING = Object.freeze({
  free: { monthlyUsd: 0 },
  pro: { monthlyUsd: 19, annualUsd: 149 },
  team: { perUserMonthlyUsd: 24, minSeats: 2 },
  pilot: { feeUsd: 2500, days: 14, requestOnly: true, publicPrice: false },
  perBlockBilling: false,
  catastrophicDeniesFree: true,
});

/** Chargebee/NFX axes: autonomy, attribution, workload predictability (0..1). */
function recommendValueMetric({ autonomy, attribution, predictability }) {
  for (const [k, v] of Object.entries({ autonomy, attribution, predictability })) {
    if (typeof v !== 'number' || v < 0 || v > 1) throw new Error(`${k} must be 0..1`);
  }
  // ThumbGate today: high autonomy (PreToolUse decision), attribution is
  // provable per prevented repeat but disputed per incident value, workload
  // spiky. Verdict: hybrid — predictable seat access (primary) + protected
  // capacity (agents/repos/rule-packs) as secondary meter to TEST, with
  // outcome ledger reported, not billed.
  if (attribution >= 0.8 && predictability >= 0.7) return 'outcome-candidate';
  if (autonomy >= 0.6) return 'hybrid-seat-plus-capacity';
  return 'seat';
}

/** Schematic 2x2 Feature Value Matrix: usage x perceived value. */
function classifyFeature({ usage, perceivedValue }) {
  const hiU = usage >= 0.5, hiV = perceivedValue >= 0.5;
  if (hiU && hiV) return 'leader';       // core paid value
  if (hiU && !hiV) return 'filler';      // table stakes, keep free/cheap
  if (!hiU && hiV) return 'add-on';      // high-value niche, package up
  return 'detractor';                    // cut / never gate behind paywall noise
}

/**
 * Schematic matrix applied to ThumbGate (estimates, labeled as such —
 * replace with WTP-interview + usage data; never present as measured).
 */
const FEATURE_VALUE_MATRIX = Object.freeze([
  { feature: 'Catastrophic + secret denies', usage: 0.9, perceivedValue: 0.9, tier: 'free', note: 'leader but FREE by law — trust wedge, never paywalled' },
  { feature: 'Learned prevention rules (thumbs loop)', usage: 0.8, perceivedValue: 0.9, tier: 'pro', note: 'leader: core paid value' },
  { feature: 'Memory / recall / exports', usage: 0.6, perceivedValue: 0.7, tier: 'pro', note: 'leader' },
  { feature: 'Shared team rules + audit log', usage: 0.5, perceivedValue: 0.9, tier: 'team', note: 'leader for teams' },
  { feature: 'Gate Blame / evidence pack', usage: 0.3, perceivedValue: 0.9, tier: 'team-addon-candidate', note: 'add-on: compliance value, low frequency' },
  { feature: 'Agent-change inventory / CBOM evidence', usage: 0.2, perceivedValue: 0.8, tier: 'team-addon-candidate', note: 'add-on candidate, Igor approval before any SKU' },
  { feature: 'Dashboard charts', usage: 0.7, perceivedValue: 0.3, tier: 'free', note: 'filler: table stakes' },
  { feature: 'Per-block credits / burn table', usage: 0.1, perceivedValue: 0.1, tier: 'never', note: 'detractor: confusion + perverse incentive, rejected' },
].map((f) => ({ ...f, quadrant: classifyFeature(f), evidence: 'estimate-unmeasured' })));

/** Schematic 4 Ts gate for any pricing experiment. */
function fourTsCheck(exp) {
  const checks = {
    transparency: Boolean(exp.publicPriceUnchanged),
    trust: exp.perBlockBilling === false && exp.catastrophicDeniesFree === true,
    testability: Boolean(exp.primaryMetric && exp.shipRule && exp.killRule && exp.minSample > 0),
    timeToValue: Boolean(exp.valueVisibleBeforePaywall),
  };
  return { checks, pass: Object.values(checks).every(Boolean) };
}

const PRICING_EXPERIMENTS = Object.freeze([
  {
    id: 'exp-capacity-meter-shadow',
    hypothesis: 'Protected-agent/repo capacity predicts Team expansion better than seats alone',
    primaryMetric: 'team_expansion_rate', minSample: 30,
    shipRule: 'capacity correlates with expansion and zero bill-shock complaints in shadow billing',
    killRule: 'buyers cannot forecast bill in 5/5 WTP interviews',
    publicPriceUnchanged: true, perBlockBilling: false, catastrophicDeniesFree: true,
    valueVisibleBeforePaywall: true, mode: 'shadow-only-no-charge',
  },
  {
    id: 'exp-outcome-ledger-roi',
    hypothesis: 'Prevented-repeat ledger with customer-supplied cost-per-incident converts pilots',
    primaryMetric: 'pilot_to_paid_conversion', minSample: 10,
    shipRule: '>=3 paid pilots convert with co-created ROI criteria met',
    killRule: 'attribution disputed in majority of pilot reviews',
    publicPriceUnchanged: true, perBlockBilling: false, catastrophicDeniesFree: true,
    valueVisibleBeforePaywall: true, mode: 'report-only-never-invoiced',
  },
  {
    id: 'exp-annual-anchor',
    hypothesis: 'Annual Pro anchor ($149/yr vs $19/mo) lifts checkout completion',
    primaryMetric: 'checkout_completion_rate', minSample: 200,
    shipRule: 'completion up with no refund-rate increase',
    killRule: 'completion flat/down after min sample',
    publicPriceUnchanged: true, perBlockBilling: false, catastrophicDeniesFree: true,
    valueVisibleBeforePaywall: true, mode: 'presentation-only',
  },
  {
    id: 'exp-addon-evidence-pack-wtp',
    hypothesis: 'Evidence pack is an add-on (low usage, high value), not a tier gate',
    primaryMetric: 'wtp_interviews_positive', minSample: 15,
    shipRule: '>=8/15 name a budget owner + price band unprompted',
    killRule: '<3/15 see budget; keep in Team, no new SKU',
    publicPriceUnchanged: true, perBlockBilling: false, catastrophicDeniesFree: true,
    valueVisibleBeforePaywall: true, mode: 'interviews-only-no-sku',
  },
]);

/** Honest $100M math. Hypothetical arithmetic, NOT a forecast. */
function revenueMath(targetArrUsd = 100_000_000) {
  const proAnnual = CANONICAL_PRICING.pro.monthlyUsd * 12;         // 228
  const teamSeatAnnual = CANONICAL_PRICING.team.perUserMonthlyUsd * 12; // 288
  const ceil = (n) => Math.ceil(n);
  return {
    targetArrUsd,
    label: 'hypothetical-arithmetic-not-forecast',
    proSubscribersNeeded: ceil(targetArrUsd / proAnnual),
    teamSeatsNeeded: ceil(targetArrUsd / teamSeatAnnual),
    teamAccountsAt10Seats: ceil(targetArrUsd / (teamSeatAnnual * 10)),
    teamAccountsAt50Seats: ceil(targetArrUsd / (teamSeatAnnual * 50)),
    pilotsForTargetRevenue: ceil(targetArrUsd / CANONICAL_PRICING.pilot.feeUsd),
    milestones: [10_000, 100_000, 1_000_000, 10_000_000].map((mrr) => ({
      mrrUsd: mrr,
      proSubscribers: ceil(mrr / CANONICAL_PRICING.pro.monthlyUsd),
      teamSeats: ceil(mrr / CANONICAL_PRICING.team.perUserMonthlyUsd),
    })),
  };
}

/**
 * NFX paid-pilot ROI: success criteria co-created with buyer, cost inputs
 * supplied BY the customer — never invented by ThumbGate.
 */
function evaluatePilotRoi({ preventedRepeats, customerCostPerIncidentUsd, falsePositiveRate, criteria }) {
  if (customerCostPerIncidentUsd == null) {
    return { status: 'unknown', reason: 'customer cost-per-incident not supplied; ROI not invented' };
  }
  const grossValueUsd = preventedRepeats * customerCostPerIncidentUsd;
  const met = preventedRepeats >= criteria.minPreventedRepeats
    && falsePositiveRate <= criteria.maxFalsePositiveRate;
  return {
    status: met ? 'criteria-met' : 'criteria-not-met',
    grossValueUsd, pilotFeeUsd: CANONICAL_PRICING.pilot.feeUsd,
    netVsPilotFeeUsd: grossValueUsd - CANONICAL_PRICING.pilot.feeUsd,
    label: 'customer-supplied-inputs',
  };
}

module.exports = {
  CANONICAL_PRICING, FEATURE_VALUE_MATRIX, PRICING_EXPERIMENTS,
  recommendValueMetric, classifyFeature, fourTsCheck, revenueMath, evaluatePilotRoi,
};
