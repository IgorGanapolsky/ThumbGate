---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-08-paid-orders-from-checkout-sessions.md
doc_sha256: 3d3d70308b744c7ad190bf46bb63c19f1fee6ad4c08729d855c38cf511a5e5b1
reviewer_run: a26b2cb7f7a8f9f20
verdict: GO
blockers: 0
---

Reviewer verdict: GO (no Blocker; resolve Majors 1-4). The reviewer confirmed against the code that a webhook ledger row and its session share `orderId`, are merged and counted once, and that the session's `external` classification wins over the ledger row's `unknown`; `livemode: false` and an owner-listed address are excluded.

## Findings and resolution

Major
1. Refund exclusion not supported (the webhook ledger never records refunds). Resolved: Goals and Risks now say refunds are not subtracted, with the rejected options (expand latest charge, `charge.refunded` handler) recorded; changeset says so too.
2. The gate to `complete: true` undocumented (an orphan ledger row demotes to `stripe_partial`). Resolved: documented in Plan; a test covers an orphan ledger row (`unclassified: 1`).
3. No test for the merge path. Resolved: test added for ledger row plus session counting once, a test-mode session with a ledger row, and an orphan row.
4. `no_payment_required` sessions counted as paid orders. Resolved: `amount_total > 0` required; test added.

Nits: payment-intent rationale corrected (no buyer address); owner exclusion dependence on `THUMBGATE_OWNER_EMAILS` recorded under Accepted trade-offs; busy Stripe read slot yields `ledger_only` as before.
