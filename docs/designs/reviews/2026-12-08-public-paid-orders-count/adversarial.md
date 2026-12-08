---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-08-public-paid-orders-count.md
doc_sha256: 116a14e1a4539333706b6583442e82aa9dab5b0f4184f0aa0b6f428927b6a6e9
reviewer_run: aae5c7fecf2d262ad
verdict: GO
blockers: 0
---

Reviewer verdict: GO (no Blocker; resolve Majors 1-5 before merge). The public endpoint is bounded and cached; failure returns nulls or `ledger_only` and never a 500; output is counts only.

## Findings and resolution

Major
1. Cache stampede and shared Stripe read slots (cache written only after the await, no in-flight tracking; the two-slot Stripe read cap is shared with the owner console; a late `ledger_only` write could overwrite a good entry). Resolved in code and doc: one in-flight refresh shared by concurrent requests, a `ledger_only` result never replaces a better cached value, test for both added. Residual: one 5 second slot hold per 10 minutes (Risks).
2. Reconciliation is not exact: the charge list is capped at 100 and `partial` fell to `ledger_only`. Resolved: `partial` now keeps the reconciled charges and reports `stripe_partial` with `complete: false` (lower bound); pagination is an accepted trade-off.
3. Consumer semantics undefined. Resolved: basis table, `complete` and `asOf` fields.
4. Public disclosure asserted as safe. Resolved: Risks entry naming the decision (Igor's request via the coordinator relay) and the low-volume inference risk, accepted.
5. Missing Risks section and alternatives. Resolved: Risks and Mitigations, Accepted trade-offs, cache-only and no-PII-flag alternatives added.
6. Process: the doc was written alongside the code. Resolved: Status now says so.

Nits addressed where cheap: "paid order" and window rule defined, tests for `partial`, concurrency and fallback added, cache reset hook added.
