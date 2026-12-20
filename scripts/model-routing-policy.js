'use strict';
// Model routing per Anthropic optimizing-for-cost-and-intelligence (2026-12-20).
// Free wins first: prompt caching, token hygiene, batch (50% off, <=24h).
// Tradeoffs: model tier + effort. Compare cost per completed task, not per token.
const TIERS = Object.freeze({
  classify: { model: 'claude-haiku-5-5', effort: 'low', cache: '5m', batch: true, maxTurns: 3 },
  triage: { model: 'claude-haiku-5-5', effort: 'low', cache: '5m', batch: true, maxTurns: 5 },
  draft: { model: 'claude-sonnet-5-5', effort: 'low', cache: '5m', batch: false, maxTurns: 10 },
  code: { model: 'claude-sonnet-5-5', effort: 'low', cache: '5m', batch: false, maxTurns: 10, rerunFailuresAt: 'high' },
  review: { model: 'claude-sonnet-5-5', effort: 'high', cache: '1h', batch: false, maxTurns: 10 },
  irreversible: { model: 'claude-opus-5-5', effort: 'high', cache: '1h', batch: false, maxTurns: 10, humanApproval: true },
});
function route(taskKind, env = process.env) {
  const t = TIERS[taskKind] || TIERS.draft;
  return { ...t, model: env.THUMBGATE_ROUTING_MODEL || t.model };
}
module.exports = { TIERS, route };
