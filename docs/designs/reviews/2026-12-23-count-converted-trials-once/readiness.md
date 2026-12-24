---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-23-count-converted-trials-once.md
doc_sha256: 284035cf847b72a0aadb294612b5a8cd0ea586b0bef3edc68f19f83f75eb2e0f
reviewer_run: a459f96c973c0d7aa
verdict: GO
blockers: 0
---

# Implementation readiness review

This is the run on the final text. The reviewer read the design, the adversarial review, the named functions in `scripts/billing.js`, `scripts/metrics-real.js`, `scripts/live-dashboard.js`, `scripts/child-job.js`, `scripts/billing-summary-worker.js`, parts of the tests and the Stripe 23.4.0 types. It ran no tests.

Earlier runs on earlier text:

- a264d8ea87df3afe5: GO, 4 Majors (where the listing call goes, what "incomplete" sets, multi-seat matching, missing tests). It stopped reading early after a hook warning. All four were resolved in the text.
- aadaaf4768c544e48: NO-GO, 1 Blocker (the hosted public count is kept by the parent in `scripts/metrics-real.js`, so the planned cache rule would never apply) and 1 Major (the dashboard child's 8-second wait). Both resolved.
- aa9e55d244a938b74: GO, 1 Major (a kept `stripe_partial` count was not protected). Resolved.

## Blocker

None.

## Major

None. All six adversarial Majors are resolved in the current text.

## Nit, carried into the build

1. The catalog returns `{ productIds, prices }`; where `productId` was used as a value, fall back to null.
2. More than 100 active prices would leave the result `partial`; ignore `has_more` on that one list when every wanted id was found.
3. When a later invoice page fails, keep the invoices already read and apply the reach-back rule to them.
4. New cases go in `tests/billing.test.js`; a test that drives the default listing needs `CONFIG.STRIPE_SECRET_KEY` set.

Verdict: GO
