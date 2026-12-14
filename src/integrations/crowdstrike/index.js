'use strict';

/**
 * CrowdStrike Falcon integration for ThumbGate.
 *
 * Two independent pieces, both opt-in:
 *
 *   falconContext  — read-only context on a blocked action's receipt (env: THUMBGATE_CROWDSTRIKE_CONTEXT=1)
 *   policyPacks    — a vendor-published control compiled into a gate rule from JSON, no code change
 *
 * Nothing here runs unless a caller asks for it, and nothing here writes to Falcon.
 */

const falconContext = require('./falcon-context');
const policyPacks = require('./policy-pack');

module.exports = {
  ...falconContext,
  policyPacks,
};
