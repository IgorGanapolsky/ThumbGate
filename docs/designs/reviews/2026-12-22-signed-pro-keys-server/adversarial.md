---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-22-signed-pro-keys-server.md
doc_sha256: 7d64ce2779ed37cebf109af0363676cf40ed8bb44a936d413cf4bce059264f2c
reviewer_run: a8476c729535f8c24
verdict: GO
blockers: 0
---

# Adversarial design review (Goldfish, doc plus code)

The reviewer checked the doc against `scripts/billing.js`, `src/api/server.js`, `scripts/entitlement.js`, `scripts/license.js`, `scripts/license-refresh.js` and the phase 1 doc. It confirmed: no code requires the `tg_` prefix beyond four special cases that `tg_s_` does not match; the shape check keeps `__proto__` lookups out of the store; a 128-bit key makes the status codes useless as an existence oracle; the client hardcodes `https://thumbgate.ai`; a 401 drops the client's token and a 409 does not.

Blockers: none.

Majors and resolutions in the revised doc:
1. Reuse path bypass: a credit-pack key reused for a later subscription stays unmarked (also SSO restore and admin provision keys). Resolved as an accepted limit in the new Risks section; the counter now counts these keys regardless of age; phase 2 is the fix.
2. `legacySubscriptionKeys` blind when no marker key exists. Resolved: counts every active unmarked subscription key.
3. The store-health guard is defeated by writers that overwrite a corrupt store. Resolved by recording it in Risks with the real effect (404 changes nothing on the client, tokens keep working to `exp`, the `unknown` counter is the canary) and a client-behavior section; fixing the writers is a separate change.
4. The unauthenticated metrics endpoint would scan the store on every hit; "inert on merge" overstated. Resolved: the counter is computed from the cached store and memoized 60 seconds; Overview now says the route exists on merge and answers 503.
5. Limiter bypass through IPv6 buckets, eviction flush, untested `X-Real-IP` trust, per-process state. Resolved: IPv6 bucketed by /64, replicas noted, forged-header staged check added, tests listed.
6. The store cache is weak under write churn. Resolved: key includes inode, read-only use, cost bound stated honestly.
7. "Active and paid" overstated. Resolved: reworded to the key store flag; `past_due`, `unpaid`, `paused`, disputes and refunds recorded in Risks.
8. No Risks section. Resolved: Risks and limits added (signing key in the web process, unauthenticated surface, unbound tokens, TTL override, redirect).

Nits taken: non-empty `customerId` for row 5; the missing tests added to the implementation plan; counters reconciled; the key-binding claim and an injected TTL option are left to phase 2.

Verdict: GO. No Blocker.
