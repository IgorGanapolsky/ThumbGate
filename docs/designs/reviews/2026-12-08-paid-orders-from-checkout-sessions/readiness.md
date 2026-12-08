---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-08-paid-orders-from-checkout-sessions.md
doc_sha256: ea439b98716e9065a940eb6f0ee08e31978fe49508d25f87e40aaf87073ac981
reviewer_run: aea2c139054ccd02d
verdict: GO
blockers: 0
---

Reviewer verdict: GO. No Blocker. The reviewer confirmed all four Majors of the adversarial review (refunds, the gate to `complete: true`, the merge-path test, zero-amount sessions) are resolved in the doc, the code and the tests, and that the worked test example in the doc agrees with the test.

## Findings left as recorded notes (not folded into the doc)

The change is already implemented; the code and its comments are the source of truth for these specification gaps.

1. Entry mapping detail (Major): event name `stripe_checkout_session_paid`, `customerId` falls back to the session id, ledger field names `amountCents`, `amountKnown` and ISO `timestamp`, `evidence` = session id, `metadata.sessionId`, `customer_email` fallback for the address. See `listStripeCompletedCheckoutOrders` in `scripts/billing.js`.
2. Call mechanics (Major): each page goes through `withStripeReadSlot` and `withTimeout` with `min(8000, deadline - now)` and `maxNetworkRetries: 0`; a deadline hit, or `has_more` on the last allowed page, gives `partial`; a throw gives `partial` when rows were read and `unavailable` when none were; no key and no injected client gives `unconfigured`, a client that cannot be built gives `unavailable`.
3. Test gaps (Major): no tests for `unconfigured`, `unavailable`, deadline-triggered `partial` or a throw after some rows, and the orphan-ledger demotion to `stripe_partial` is tested at the counter level (`unclassified: 1`) only. Accepted: each is a small branch of one function, and an unexpected status falls to `ledger_only`, the safe lower-bound result.
4. Nits: changeset is `thumbgate` patch; the post-deploy check against 0 paid orders cannot prove owner exclusion in production; the Plan reads as future work though the code is written.
