---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-08-public-paid-orders-count.md
doc_sha256: 116a14e1a4539333706b6583442e82aa9dab5b0f4184f0aa0b6f428927b6a6e9
reviewer_run: a5d0a94d21ad35212
verdict: GO
blockers: 0
---

Reviewer summary: the proposal adds a `paidOrders` object to the public `/v1/metrics/real` endpoint. No section was unparaphrasable, so there are no Blockers.

## Findings and resolution

Major
1. Lookback and pagination of reconciliation undefined. Resolved: Risks section states the 100-charge cap and the new `stripe_partial` basis (lower bound).
2. `ledger_only` shows a false zero next to a valid-looking basis. Resolved: basis table with a consumer rule per value, plus a `complete` flag; `ledger_only` must never be reported as zero.
3. Verification "must be 0" cannot tell a correct zero from the failure being fixed. Resolved: a unit test now counts reconciled charges; the post-merge check also requires `complete: true` or reports why not (Accepted trade-offs).
4. Cache and failure behaviour under-specified. Resolved: single in-flight refresh, stale value kept on a failed refresh, per-process cache, 5 second reconcile deadline.

Nits
5. Undefined terms: partly resolved (basis table, "paid order" definition); the classifier rules are the existing `classifyRevenueRecord`.
6. "Stripe confirms" resolved by defining paid order and basis.
7. Ordering trivia: left as is.
8. PR reference: doc status now names PR #5873.
9. Public disclosure decision: recorded under Risks (Igor's request via the coordinator relay).
10. Fixture arithmetic: Detailed Implementation Plan step 3 now lists which rows drop and why.
