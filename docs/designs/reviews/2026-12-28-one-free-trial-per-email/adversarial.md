---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-28-one-free-trial-per-email.md
doc_sha256: 92708ccfa727e4aead3a6ba74a6cfe50cbcecbec4e5c8963c263fa6a2321e026
reviewer_run: ab4458d5d1e86fd39
verdict: GO
blockers: 0
---

# Adversarial review (second round)

An earlier round (run a8bb0e0214affbfcb, text 52fcb2d6) said NO-GO with 1 blocker: replaying a
legitimate order could disable its key and cancel its subscription. The design was rewritten
(check after the fulfilled-order return, no backfill) and this fresh reviewer read the new text.

## Findings and how each was resolved

- Major: a cancel that failed because the subscription was already canceled (webhook and success page
  both cancel) was treated as not canceled. Resolved: the subscription is read again, an existing
  canceledSubscriptions entry counts as refused, and a two-caller test was added.
- Nit: put trial '0' in planView.directFields. Resolved in step 8.
- Nit: the billing.js fallback Team pay-now email. Resolved in step 7.
- Nit: explicit trial days still started a trial with trial=0. Resolved in step 1.
- Nit: a refused success page kept the "ready" content. Resolved in step 8.
- Nit: do not cancel a trial that already has a card. Resolved in step 5.
