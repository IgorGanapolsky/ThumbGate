# Save a converted trial's first payment in the revenue ledger

## Problem

A free-trial checkout writes a `$0` row to the revenue ledger (`revenue-events.jsonl`). When the trial is later paid, nothing is written. `loadResolvedRevenueEvents` drops Stripe `$0` rows, so every view built only on the ledger counts that customer as no sale:

- `GET /v1/analytics/funnel` (`getFunnelAnalytics`)
- `getBusinessAnalytics` (the `scripts/funnel-analytics.js` report)
- `getBillingSummary` when used without Stripe (dashboard and data-pipeline fallbacks)

The Stripe-backed views are already right. A Checkout webhook writes the `$0` row. Later, `listStripeCompletedCheckoutOrders` lists completed Checkout sessions and calls `addConvertedTrials`, which returns one in-memory entry per `$0` subscription session whose subscription has a paid invoice: `orderId` = Checkout session id, amount and date from the first paid invoice, and `metadata.convertedTrial`, `metadata.invoiceId`, `metadata.subscriptionId`. Two readers use it: `computePublicPaidOrders` (the public paid-order count) and `getBillingSummariesLive` (the billing summary with Stripe, which falls back to the ledger-only `getBillingSummary` figures for everything Stripe does not supply).

### Goals and non-goals

Goal: after a trial is paid, ledger-only `paidOrders` and booked revenue count it once, with the invoice amount and date.

Non-goals: ledger-only "external customer" totals (`revenue.external`) do not include this order, like any webhook order, because the ledger holds no buyer email (the saved row only raises `revenue.external.excluded.unknown` by one); renewals, refunds, entitlement, keys and emails are not touched.

## Plan

Save what those two readers already learn. No new Stripe call, no new webhook event, no Stripe settings change.

### Detailed Implementation Plan

1. New function `recordConvertedTrials(orders)` in `scripts/billing.js`. For each entry with `metadata.convertedTrial === true` and `amountCents > 0`:
   - Skip it if `classifyRevenueRecord(entry)` returns `internal` (the owner's own orders) or `test`. That function reads the entry's buyer email and `livemode`. Ledger-only paid views do not filter by it, so such a row must never be written.
   - Read the primary ledger file only (`CONFIG.REVENUE_LEDGER_PATH`, not the legacy path), once per call.
   - Write only if it holds a "`$0` row" for this order (`provider === 'stripe'`, same `orderId`, `amountKnown`, `amountCents === 0`) and no row of this order has `metadata.convertedTrial`. The `$0` row proves this server's webhook recorded the checkout, so other Stripe sales in the account, local ledgers and tenant ledgers (a tenant request reads its own data folder, which never holds the row) gain nothing. Reading only the primary file also means a read can never create it and thereby hide a legacy ledger.
   - Append one row with `appendRevenueEvent`, passing: `provider: 'stripe'`; `event: 'stripe_checkout_session_paid'`; `status: 'paid'`; `orderId` and `evidence` = `entry.orderId`; the `$0` row's `customerId`, `installId`, `traceId`, `attribution` and `recurringInterval`; `amountCents`, `currency` and `timestamp` (first payment) from the entry; `amountKnown: true` (without it the order adds nothing to booked revenue).
   - `metadata` is the `$0` row's `metadata` plus its journey fields (`extractJourneyFields` of the row, so `acquisitionId` survives), with `seatCount` removed, plus `invoiceId`, `subscriptionId`, `convertedTrial: true`, `stripeReconciled: true`. All markers live in `metadata`, because `appendRevenueEvent` drops unknown top-level fields. `seatCount` is removed so that a late row can never win the Team seat lookup over a newer purchase.
   - No email is stored.
   - `appendRevenueEvent` reports a failed write as `{ written: false }`; log it with `console.error` as `[billing] converted trial not saved: <order id> <reason>`, no email. Also catch anything thrown. A read of revenue must never fail because the save failed.
2. `appendRevenueEvent` accepts an optional `timestamp` (default: now, as before).
3. `loadResolvedRevenueEvents` collapses the pair first: for each Stripe `orderId` that has a `metadata.convertedTrial` row, keep the first such row and drop that order's `$0` rows and any duplicate converted rows. Other orders are untouched. This runs on the full ledger, before the time window.
4. In `scripts/checkout-follow-up.js`, ignore rows with `metadata.convertedTrial` when deciding whether a checkout click was paid. The original `$0` row still covers the click that started the trial, and an abandoned upgrade click made during the trial stays on the follow-up list.
5. Call `recordConvertedTrials` right after the listing in `computePublicPaidOrders` and in `getBillingSummariesLive`, before the ledger is read.

### Why it cannot count a sale twice

- Ledger pair (`$0` row and paid row): collapsed by step 3.
- Two processes saving at once (the web server, and the child process that builds billing summaries and writes the same file): both rows are written; step 3 keeps one.
- Saved row plus the live entry for the same order: `mergeRevenueEvents`, which combines live entries with ledger rows, matches them by order id.
- Saved row plus the live charge entry (from the charge reconciliation in the billing summary) for the same payment: `findCheckoutRowForCharge` pairs them (event starts with `stripe_checkout`, same customer, amount and currency, within 72 hours).
- A replayed checkout webhook: it already skips writing when a paid row with that order id exists.
- The `$0` checkout also leaves funnel "paid" records; `dropZeroAmountPaidEvents` already removes them, before and after this change.

### Raw ledger readers (no collapse)

- Team plan check (`teamPlanAllows`): asks only whether any row matches; the `$0` row already matches.
- Team seat lookup (`teamSeatsFor`): skips the new row, which has no `seatCount`.
- `scripts/cohort-funnel.js`: ignores the `$0` row as unpaid and counts the new row as paid, which is true.
- `scripts/checkout-follow-up.js`: skips the new row (step 4).

## Alternatives

1. **Webhook on `invoice.paid`.** Event-driven and immediate, but the live Stripe endpoint would have to send `invoice.paid` (a Stripe settings change), it needs a session lookup on every paid invoice to tell a first trial payment from a renewal, and it would not fill in trials that converted before it shipped. Rejected.
2. **Make the ledger-only views call Stripe.** The reconciliation can take tens of seconds and has caused 503s. Rejected.
3. **Leave it.** The funnel report would keep saying no sale after the first trial customer pays. Rejected.

## Accepted trade-offs

- The save happens when a Stripe-backed view is next read (the public count refreshes at most every 10 minutes, on demand), not at the moment of payment. That read is public, so anyone can trigger the save, but its content comes only from Stripe and it is written once per order.
- Ledger-only external-customer figures do not include the saved row, as for every webhook order. Once a session is older than the listing limit, the public count treats the row as unclassified and marks itself partial, again as for any old webhook order.
- It depends on a read path writing to disk. The write is append-only, idempotent at read time, and cannot fail the read.
- A conversion beyond the listing and invoice limits (5 pages of 100 each) is never saved. The public count cannot see it either; the billing summary may, through its charge list.
- A refund after conversion is not reflected in ledger-only views, the same as for any other order.

## Files

- `scripts/billing.js`
- `scripts/checkout-follow-up.js`
- `tests/converted-trial-ledger.test.js`
- `package.json` (append the new test file to the `test:billing` script, which `npm test` runs; the suite parity test requires it)
- `.changeset/save-converted-trial-revenue.md` (patch)
- `docs/designs/2026-12-29-save-converted-trial-revenue.md` and its review reports in `docs/designs/reviews/2026-12-29-save-converted-trial-revenue/`

## Verification

One phase. Tests first, failing on the current code.

Setup: deliver a real `$0` `checkout.session.completed` to `handleWebhook` (buyer address on a real-looking domain, not `example.com`, which classifies as `test`; `livemode: true`; a web `sessionId` and `seatCount` in the metadata). The conversion comes from the real listing: `listStripeCompletedCheckoutOrders` with a fake `stripeClient` that returns the session and its paid invoice.

Cases:

- One paid order with the invoice amount and date in `getBusinessAnalytics` and `getBillingSummary` (`revenue.paidOrders`, `revenue.bookedRevenueCents`, `revenue.latestPaidAt` or the order's own timestamp).
- `getFunnelAnalytics` reports no order count, only rates: seed one acquisition funnel event and assert `conversionRates.acquisitionToPaid` goes from 0 to 1.
- Each call site saves on its own: `countStripeVerifiedPaidOrdersLive({ reconcile })` and `getBillingSummariesLive(..., { listStripeCheckoutOrdersFn })`.
- A second read writes no second row; duplicate rows count once.
- The saved row has no `seatCount` and no email.
- A window holding the `$0` row but not the payment counts nothing.
- No `$0` row means no write; a `$0` row only in a legacy file writes no primary file.
- Owner and test entries are not saved.
- A failing write (stub `fs.appendFileSync`, which `appendJsonlRecord` uses) does not break the read.
- A merged live entry and charge count once.
- The follow-up list keeps a click made during the trial.

<!-- design-review
verdict: GO
doc_sha256: 14f07a9fd1c0774c1b6792c235a5ad5142d6bab2cb35c61263e37a107cc89d9d
author_run: session_01XTbxEWn8SUjMULHDANMApW
stamped_at: 2026-12-29T08:01:02Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-29-save-converted-trial-revenue/comprehension.md
report_sha256 comprehension: bb18be838909c5dc7e4c65127f70cfc2551a5cf2c811f0e4e0464af637d11188
review adversarial: docs/designs/reviews/2026-12-29-save-converted-trial-revenue/adversarial.md
report_sha256 adversarial: 4faa111c1cf1f5571dcf6a9e9d101b1eb8b1cd5a43f9d6b2eed52f4225d74d0a
review readiness: docs/designs/reviews/2026-12-29-save-converted-trial-revenue/readiness.md
report_sha256 readiness: a6ff0b674c8fb5f98c14434b7bb855c7d9e5991955471a7fc638247d13f2bcd1
-->
