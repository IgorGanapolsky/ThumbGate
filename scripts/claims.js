'use strict';

/**
 * Claim strings the CLI prints. config/product-facts.json is the source of truth and is not shipped in the npm
 * package, so the words live here and tests/claims-drift.test.js fails when they drift from the facts.
 */

// Exact `terms` meanings from config/product-facts.json.
const WARNING_MEANING = 'The agent sees a warning before execution. The command can still run.';
const DENIED_MEANING = 'The hook stops the command before it runs.';
const STRICT_MEANING = 'THUMBGATE_STRICT_ENFORCEMENT=1. Checks that only warn by default deny instead, except a rule learned from a single thumbs-down.';

// Opening words of the first `proOnly` entry; the facts append "(free keeps {freeRules})".
const PRO_RULES_CLAIM = 'Unlimited active learned rules';

function freeRuleCap() {
  try { return require('./rate-limiter').FREE_TIER_MAX_GATES || 3; } catch { return 3; }
}

/** What a saved rule does at runtime, in the product-facts words. `savedMode` is the rule's stored action. */
function savedModeLines(savedMode) {
  const mode = String(savedMode || 'warn').toLowerCase() === 'block' || String(savedMode).toLowerCase() === 'deny' ? 'deny' : 'warn';
  return [
    `Saved mode: ${mode} (what the rule asks for). In practice a learned rule warns by default.`,
    `Warning: ${WARNING_MEANING}`,
    `Strict mode: ${STRICT_MEANING}`,
  ];
}

module.exports = { WARNING_MEANING, DENIED_MEANING, STRICT_MEANING, PRO_RULES_CLAIM, freeRuleCap, savedModeLines };
