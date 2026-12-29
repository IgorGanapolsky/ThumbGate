# Save a converted trial's first payment in the revenue ledger

## Problem

A free-trial checkout writes a `$0` row to the revenue ledger (`revenue-events.jsonl`). When the trial is later paid, nothing is written. `loadResolvedRevenueEvents` drops Stripe `$0` rows, so every view built only on the ledger counts that customer as no sale:

- `GET /v1/analytics/funnel` (`getFunnelAnalytics`)
- `getBusinessAnalytics` (the `scripts/funnel-analytics.js` report)
- `getBillingSummary` when used without Stripe (dashboard and data-pipeline fallbacks)

The Stripe-backed views are already right. `listStripeCompletedCheckoutOrders` calls `addConvertedTrials`, which returns one entry per trial session whose subscription has a paid invoice: `orderId` = Checkout session id, amount and date from the first paid invoice, `metadata.convertedTrial: true`. It is used by `computePublicPaidOrders` (public paid-order count) and `getBillingSummariesLive` (billing summary). Those entries live only in memory.

## Plan

Save what those two readers already learn. No new Stripe call, no new webhook event, no Stripe settings change.

### Detailed Implementation Plan

1. New function `recordConvertedTrials(orders)` in `scripts/billing.js`. For each entry with `metadata.convertedTrial` and `amountCents > 0`:
   - Read the ledger once per call. Find rows with `provider === 'stripe'` and `orderId` equal to the entry's `orderId`.
   - Write only if there is a `$0` row for that order (proof that this server's own webhook recorded the checkout) and no row for it already has `metadata.convertedTrial`. This keeps other Stripe sales in the same account, and local or tenant ledgers that never saw the checkout, from gaining rows.
   - Append one row with `appendRevenueEvent`: `event: 'stripe_checkout_session_paid'`, `status: 'paid'`, the `$0` row's `customerId`, `installId`, `traceId`, `attribution` and `metadata`, plus `invoiceId`, `subscriptionId`, `convertedTrial: true`, `stripeReconciled: true`; `amountCents` and `currency` from the entry; `timestamp` = the first payment's time.
   - No email is stored. If `classifyRevenueRecord(entry)` says `internal` or `test`, store that word as `identityClassification`, so ledger-only owner and test filtering keeps working.
   - Skip everything under a tenant data scope (`tenantDataScope()` from `scripts/feedback-scope.js`).
   - Any error is caught and logged. A read of revenue must never fail because the save failed.
2. `appendRevenueEvent` accepts three optional fields: `timestamp` (default: now, as before), `livemode` and `identityClassification` (written only when given).
3. `loadResolvedRevenueEvents` collapses the pair before anything else: for each Stripe `orderId` that has a `convertedTrial` row, keep the first such row and drop that order's `$0` rows and any duplicate `convertedTrial` rows. Orders without a `convertedTrial` row are untouched. This runs on the full ledger, before the time window is applied.
4. Call `recordConvertedTrials` right after the listing in `computePublicPaidOrders` and in `getBillingSummariesLive`, before the ledger is read.

### Why it cannot count a sale twice

- Ledger pair (`$0` row and paid row): collapsed by step 3.
- Two processes saving at once (the server and the billing-summary child): both rows are written; step 3 keeps one.
- Saved row plus the live entry for the same order: `mergeRevenueEvents` matches them by order id, as it does today for a webhook row.
- Saved row plus the live charge entry for the same payment: `findCheckoutRowForCharge` pairs them (event starts with `stripe_checkout`, same customer, amount, within 72 hours), as for any checkout row.
- A replayed checkout webhook: it already skips writing when a paid row with that order id exists.

### What does not change

A trial that was cancelled, or whose card failed, has no paid invoice, so nothing is saved. Renewals are not saved (the ledger records orders, not renewals). Entitlement, keys and emails are not touched. Raw ledger readers (team plan and seat lookup, `scripts/cohort-funnel.js`, `scripts/checkout-follow-up.js`) see one extra paid row for a customer who has in fact paid.

## Alternatives

1. **Webhook on `invoice.paid`.** Event-driven and immediate, but the live Stripe endpoint would have to send `invoice.paid` (a Stripe settings change), it needs a session lookup on every paid invoice to tell a first trial payment from a renewal, and it would not fill in trials that converted before it shipped. Rejected.
2. **Make the ledger-only views call Stripe.** The reconciliation can take tens of seconds and has caused 503s. Rejected.
3. **Leave it.** The funnel report would keep saying no sale after the first trial customer pays. Rejected.

## Accepted trade-offs

- The save happens when a Stripe-backed view is next read (the public count refreshes at most every 10 minutes, on demand), not at the moment of payment.
- It depends on a read path writing to disk. The write is append-only, idempotent at read time, and cannot fail the read.
- A conversion older than the listing and invoice page limits is never saved; it is equally invisible to the Stripe-backed views today.
- A refund after conversion is not reflected in ledger-only views, the same as for any other order.

## Files

- `scripts/billing.js`
- `tests/converted-trial-ledger.test.js`
- `.changeset/save-converted-trial-revenue.md`
- `docs/designs/2026-12-29-save-converted-trial-revenue.md`

## Verification

Tests first, failing on the current code: a `$0` trial row plus a converted entry gives one paid order with the invoice amount and date in `getFunnelAnalytics`, `getBusinessAnalytics` and `getBillingSummary`; a second read writes no second row; duplicate rows count once; no `$0` row means no write; owner and test entries are excluded; a failing write does not break the read; merged live entry and charge count once.
