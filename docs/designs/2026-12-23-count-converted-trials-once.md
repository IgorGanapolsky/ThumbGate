# Count converted trials once

Date: 2026-12-23. Author: Claude. Brief: `docs/designs/reviews/2026-12-23-count-converted-trials-once/concepts_brief.md`. Linear: AGENT-4180.

## Problem

ThumbGate sells subscriptions through Stripe Checkout. A checkout with a 14-day trial charges $0, and the money arrives later on an invoice. Reproduced on 2026-12-23 with the real webhook handler and summary functions, a fake Stripe client and temp ledgers:

| Case | Charged | Public paid orders | Summary external orders | Summary paid orders |
| --- | --- | --- | --- | --- |
| Team trial converts (2 seats) | $48 | 0 | 0 | 0 |
| Pro trial converts | $19 | 0 | 1 | 1 |
| Team paid at checkout | $48 | 1 | 0 | 1 |
| Pro paid at checkout | $19 | 1 | 1 | 2 ($38 booked) |

Each row should read 1 order for the amount charged.

Three causes, all in `scripts/billing.js`:

1. The webhook handles `checkout.session.*` and `customer.subscription.deleted` only, and `listStripeCompletedCheckoutOrders` lists only sessions that charged more than 0. Nothing reads a trial's first paid invoice for the public count.
2. `buildStripePriceCatalog` knows one product, the one of `STRIPE_PRICE_ID`. Team is sold on another product, so `listStripeReconciledRevenueEvents` drops Team charges.
3. The webhook's row has order id `cs_…`; the row built from the charge has `ch_…`. They share no id (a charge has no `invoice` field in this SDK, and a subscription session has no payment intent), so both are counted.

## How the figures are built today

- **Ledger:** the revenue file the webhook appends to. A **checkout row** is a Stripe row written for a completed Checkout Session (event `stripe_checkout_completed`, or `stripe_checkout_session_paid` from the session listing). It has no buyer email.
- **Charge row:** what `buildStripeReconciledRevenueEvent` builds from a Stripe charge (event `stripe_charge_reconciled`, marked `metadata.stripeReconciled`).
- **Public paid-order count:** `countStripeVerifiedPaidOrdersLive` = ledger plus `listStripeCompletedCheckoutOrders`.
- **Billing summary:** `getBillingSummariesLive` = ledger and funnel records plus `listStripeReconciledRevenueEvents`, then drops Stripe rows whose known amount is 0. `revenue.paidOrders` counts rows; `revenue.external` groups rows that share an id and needs a buyer email.
- **Merging** (`mergeRevenueEvents`): an incoming row matches an existing one when they share an order key, payment intent id or charge id. A matching row marked `stripeReconciled` overwrites the existing fields; any other leaves the existing row as it is.

## Plan

### 1. The price catalog knows every product checkout sells

`listStripeReconciledRevenueEvents` also resolves, one read at a time (only two Stripe reads may run at once):

- every id from `configuredCheckoutPrices()` (Pro monthly, Pro annual, Team monthly) that the current price list does not already hold, by `prices.retrieve`;
- the Team price by lookup key (`prices.list({ lookup_keys: [TEAM_SEAT_LOOKUP_KEY], limit: 1 })`), because checkout falls back to it when the configured id is wrong. Reporting never calls `ensureTeamSeatPrice`, which can create prices.

`buildStripePriceCatalog(currentPrice, relatedPrices, extraPrices = [])` adds `extraPrices` (the two bullets above) to `prices` and keeps a set `productIds`: the current product plus each extra price's product. Both matchers test membership in that set. In production only the subscription matcher runs. If any of these reads fails, Pro reconciliation still runs and the result is `complete: false`, status `partial`.

### 2. The session listing also returns converted trials

While reading sessions, `listStripeCompletedCheckoutOrders` keeps each completed subscription session with `amount_total` 0, by subscription id. If there is at least one, it reads `stripe.invoices.list({ status: 'paid', created: { gte: <oldest kept session> }, limit: 100 })`, newest first, within the same 5-second deadline and `maxPages` (5). The subscription id of an invoice is `parent.subscription_details.subscription`, else `subscription`.

For each kept session it takes the earliest invoice of that subscription with `amount_paid` above 0 (the $0 trial invoice is skipped) and adds one row, but only if the invoices of that subscription were all read: the list ended, or the oldest invoice read is not newer than the session. Otherwise a renewal could be dated as the first payment.

Row: `timestamp` = `status_transitions.paid_at`, else invoice `created`; `provider: 'stripe'`; `event: 'stripe_checkout_session_paid'`; `status: 'paid'`; `orderId` and `evidence` = session id; `customerId`, `customerEmail`, `livemode` from the session; `amountCents` = `amount_paid`; `currency` = the invoice's; `amountKnown: true`; `metadata` = the session's plus `sessionId`, `invoiceId`, `subscriptionId`, `convertedTrial: true`, `stripeReconciled: true`.

The invoice read has its own `try`. A failure, or an incomplete list, makes the status `partial`; the paid sessions already listed are kept. In `countStripeVerifiedPaidOrdersLive`, a `stripe_partial` result with a lower `allTime` than a cached `stripe_reconciled` one does not replace it, and is retried after 60 seconds.

### 3. The billing summary gets converted trials from the same listing

Reconciliation by charge has a 3.5-second budget and times out in production, so the summary must not depend on it for a conversion. After reconciliation, `getBillingSummariesLive` calls `listStripeCompletedCheckoutOrders` (injectable as `listStripeCheckoutOrdersFn`, 5-second deadline), keeps the rows with `metadata.convertedTrial` and puts them before the charge rows. Status `partial` or `unavailable` marks the summary's `reconciliation` incomplete; `unconfigured` is ignored. This adds at most 5 seconds to a summary that takes 20 to 30.

### 4. One payment, one order

In `mergeRevenueEvents`, when a charge row matches nothing by the current rules, pair it with a row that is: provider `stripe`, event starting `stripe_checkout`, without `metadata.chargeId`, with the same customer id, amount and currency, and a timestamp within 72 hours. Pick the closest in time.

The merged row is `{ ...charge, ...checkout }` with: `metadata` = checkout's then charge's (so `chargeId`, `paymentIntentId`, `invoiceId`, `priceId`, `productId` come from the charge); `amountRefundedCents` from the charge; buyer email and internal/test classification combined as the current override does. So `orderId`, `evidence`, `event`, `timestamp` and attribution stay the checkout row's. Because it now has a `chargeId`, it cannot pair twice: two payments stay two orders. A monthly renewal is about 30 days later and never pairs.

### Walk-through: a 2-seat Team trial that converts

| Step | Rows | Public count | Summary |
| --- | --- | --- | --- |
| Trial starts | ledger `cs_1`, $0 | 0 | 0 ($0 row dropped) |
| Day 14, $48 paid | listing adds `cs_1` $48 (converted) | merges into ledger `cs_1` by order id: 1 | converted row overwrites the $0 ledger row: $48, dated at payment |
| Charge read succeeds | charge `ch_1` $48 | not used | pairs with `cs_1` (step 4): still 1 |
| Day 44 renewal | charge `ch_2` $48 | not counted | a second payment of $48, as for any renewal today |

## Goals

- Every row of the problem table reads 1 order for the amount charged, in the public count and the summary.
- A Team charge is reconciled like a Pro charge.

## Non-goals

- Counting renewals as new orders in the public count.
- Writing invoice payments to the ledger, or sending them to Google Analytics or AI-referral attribution.
- Changing prices, access, trials or any Stripe account setting.

## Alternatives

- Handle `invoice.paid` in the webhook and write a ledger row. The better long-term record. Not now: the Stripe endpoint would need a new event subscription, and past conversions would still need reading.
- Map each charge to its session through the invoice payments API. Exact, but one or two more Stripe calls per charge in a path that already times out.
- Treat the subscription id as a shared order id. Rejected: every renewal would merge into the first order and only one amount would be booked.

## Risks and limits

- Pairing matches customer, amount and time, not an id. With two equal payments inside 72 hours and only one recorded checkout, the row may pair with the other charge; the count stays right, only the date on each can differ.
- A checkout row written more than 72 hours after its charge (a delayed payment method, or a manually resent webhook) does not pair and is counted twice, as today.
- A row and its charge that fall on two sides of a window edge both show in that window.
- In a window that holds the payment but not the trial start, a converted row has source `stripe`, not the trial's campaign.
- Both listings read at most 500 sessions and 500 invoices and then report `partial`.
- Refunds of a converted invoice are not subtracted in the public count, as for checkout sessions today.
- Buyers who paid at checkout still need reconciliation for an email in the summary; that is unchanged.
- A revert restores every figure: no stored row changes.

## Detailed Implementation Plan

1. `buildStripePriceCatalog` and the two matchers (section 1).
2. `listStripeReconciledRevenueEvents`: the extra price reads (section 1).
3. `listStripeCompletedCheckoutOrders` and the cache rule (section 2).
4. `getBillingSummariesLive` (section 3).
5. `mergeRevenueEvents` with a helper `findCheckoutRowForCharge(merged, charge)` (section 4).
6. Tests. Fake charges have no `invoice` field, as in production.
   - The four problem-table cases each give 1 order with the charged amount; Team uses 2 seats.
   - The $0 trial invoice is skipped; with a renewal present the order keeps the first payment's date; a canceled trial with no paid invoice counts 0.
   - Owner and test-mode converted trials are excluded.
   - A $0 ledger row, its funnel records and the converted row give exactly 1.
   - A paired row keeps source, campaign and `orderId`; two checkouts with two charges stay 2; a charge 30 days later stays separate.
   - A failed Team price read gives `partial` while Pro still reconciles; annual Pro on its own product matches.
   - A truncated invoice list emits nothing for a session it does not reach back to.
   - An invoice failure after a good count keeps the good public count.
   - `tests/metrics-real-endpoint.test.js`: give its fake client `invoices`, so its $0 session stays a good read.

## Files

- `scripts/billing.js`
- `tests/billing.test.js`
- `tests/metrics-real-endpoint.test.js`
- `.changeset/count-converted-trials-once.md`
