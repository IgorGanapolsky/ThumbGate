'use strict';

// Complimentary Pro: the owner names email addresses in THUMBGATE_COMPLIMENTARY_PRO_EMAILS (a server setting, never
// source code). When one of those people signs in, they get their own Pro key, linked to their sign-in, so the plan
// opens with no card, no charge, no Stripe object and no key to hand over. Removing the address stops new grants;
// disableCustomerKeys(customerId) ends one already made.

const crypto = require('node:crypto');

function parseComplimentaryEmails(env = process.env) {
  return new Set(
    String(env.THUMBGATE_COMPLIMENTARY_PRO_EMAILS || '')
      .split(/[\s,;]+/)
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.includes('@')),
  );
}

function complimentaryCustomerId(email) {
  return `comp_${crypto.createHash('sha256').update(`complimentary:${email}`).digest('hex').slice(0, 24)}`;
}

// Returns { granted, linked } and never the key itself. `accountHash` is the sign-in identity hash the server links keys to.
// `alsoAllow(email)` lets the caller add people who need no listing, such as the owner's own addresses.
function ensureComplimentaryPro(email, { billing, accountHash, env = process.env, hasLinkedKey = () => false, alsoAllow = () => false }) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized || !(parseComplimentaryEmails(env).has(normalized) || alsoAllow(normalized))) return { granted: false, linked: false };
  if (hasLinkedKey(normalized)) return { granted: true, linked: true, reused: true };
  const provisioned = billing.provisionApiKey(complimentaryCustomerId(normalized), {
    customerEmail: normalized,
    plan: 'pro',
    tier: 'Pro',
    entitlementKind: 'complimentary',
    source: 'complimentary_grant',
  });
  if (!provisioned || !provisioned.key) return { granted: false, linked: false, reason: provisioned?.reason || 'no_key' };
  const linked = billing.linkKeyAccount(provisioned.key, accountHash(normalized));
  return { granted: linked, linked };
}

module.exports = { parseComplimentaryEmails, complimentaryCustomerId, ensureComplimentaryPro };
