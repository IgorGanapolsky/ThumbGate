// AI-native SDLC control bands (Anthropic playbook, Stage 6): deterministic
// detection, no model in the detector. 1σ log, 2σ diagnose read-only,
// 3σ act only via PR into review gate / pre-approved runbook.
function bandFor(value, mean, sd) {
  if (![value, mean, sd].every(Number.isFinite) || sd <= 0) return { band: 'unknown', action: 'log' };
  const z = Math.abs((value - mean) / sd);
  if (z >= 3) return { band: '3sigma', z, action: 'pr-only' };
  if (z >= 2) return { band: '2sigma', z, action: 'diagnose-readonly' };
  if (z >= 1) return { band: '1sigma', z, action: 'log' };
  return { band: 'in-band', z, action: 'none' };
}
const ARTIFACT_CHAIN = ['intent.md','spec.md','plan.md','diff+tests','pr-review-findings','incident-record'];
function validateIntent(text) {
  const required = ['## Problem','## Proposed outcome','## Constraints','## Open questions'];
  return required.filter(h => !text.includes(h));
}
module.exports = { bandFor, ARTIFACT_CHAIN, validateIntent };
