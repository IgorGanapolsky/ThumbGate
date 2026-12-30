---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-29-save-converted-trial-revenue.md
doc_sha256: 6d4a291c8023d185baf7c807986256d772719cb0c09c762d8882f71160efd409
reviewer_run: a79fb3175c4b00218
verdict: GO
blockers: 0
---

The reviewer read the document and `scripts/billing.js` and related code. Findings, as reported, with how each was resolved.

## Blockers
None.

## Major
1. Owner and test conversions would be counted as real sales, because `getFunnelAnalytics`, `getBusinessAnalytics` and `cohort-funnel.js` do not read the classification. Resolved: `internal` and `test` entries are never saved.
2. The saved row classifies as `unknown`, so ledger-only external revenue stays zero and an old row marks the public count partial. Resolved by narrowing the goal to `paidOrders` and booked revenue; listed as a non-goal and trade-off.

## Nit
3. A read could create the primary ledger and hide a legacy one. Resolved: the `$0` row must be in the primary file.
4. A late row could win the Team seat lookup. Resolved: `seatCount` is not copied.
5. The new row would drop a trial-time upgrade click from the follow-up list. Resolved: `checkout-follow-up.js` skips converted rows.
6. Markers must be in `metadata`; `livemode` unused; a failed append returns `written: false`; define the `$0` row; journey fields would be lost. All resolved in step 1.
7. Tests must use the real webhook funnel records. Resolved in Verification.
8. "Equally invisible to the Stripe-backed views" was overstated. Reworded.
9. No goals, non-goals or security note. Added.

Outside this design, inferred and not run: a paid checkout whose metadata has a web `sessionId` might add a second order. The author delivered such a checkout to `handleWebhook` and got one order, so it did not reproduce.
