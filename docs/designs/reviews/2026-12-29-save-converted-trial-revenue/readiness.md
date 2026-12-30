---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-29-save-converted-trial-revenue.md
doc_sha256: 14f07a9fd1c0774c1b6792c235a5ad5142d6bab2cb35c61263e37a107cc89d9d
reviewer_run: a6b5112823804b78e
verdict: GO
blockers: 0
---

The reviewer read the final document, the adversarial report and the named code.

Two earlier readiness runs read earlier text. Run adb6a05460b9cec44 said NO-GO: `package.json` was missing from Files, so the new test would not be in the suite (Blocker), and the arguments to `appendRevenueEvent` were incomplete (Major). Both were fixed. Run a29dfa06ceac023ce said GO with one Major (the funnel test could not be asserted as written), which was fixed.

## Blockers
None.

## Major
None.

## Adversarial findings
Both earlier Majors are resolved by the current text.

## Nit (handled in the code and tests; the document is unchanged)
1. Journey fields must be spread after the `$0` row's `metadata`, so `acquisitionId` survives.
2. Test setup: fake Stripe client, unsigned webhooks allowed, stub the other live readers, reset the public-count cache.
3. Only the positive cases can fail first; the guard cases already pass.
4. Assert `revenue.latestPaidAt`.
