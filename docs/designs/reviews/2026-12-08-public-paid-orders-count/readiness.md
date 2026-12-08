---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-08-public-paid-orders-count.md
doc_sha256: 18e58cd07f92484f32f0b2bb4ad150efd3e590656ddc3c8aa29dfee6ca838819
reviewer_run: ab6e5b87b86ed89a2
verdict: GO
blockers: 0
---

Reviewer verdict: GO. No Blocker, no Major. Every Blocker and Major of the adversarial review was confirmed resolved in the final text and in the code (single flight, stale value kept, `stripe_partial` basis, basis table with consumer rules, Risks and alternatives, Status wording). The reviewer also confirmed the 5 second reconcile deadline is honoured.

## Nits (left as is, recorded here)

1. Files and step 1 say "two functions"; the code also exports `resetPublicPaidOrdersCache` (used by tests) and has an internal helper `computePublicPaidOrders`.
2. The live-test conventions (`now` offset of 11 minutes for the stale case, building reconciled charges with a `reconciliation.status`) are in the test file, not the doc.
3. `ledger_only` carries numeric lower bounds (usually 0) with `complete: false`; only `unavailable` carries nulls.
4. The changeset is `thumbgate` patch.
5. While degraded, a kept good value keeps its original `asOf`: it means "last successfully computed".
6. The work is a single, buildable phase.
