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

Each row should read 1 order for the amount charged (see Goals for when the external column can be filled).

Three causes, all in `scripts/billing.js`:

1. The webhook handles `checkout.session.*` and `customer.subscription.deleted` only, and `listStripeCompletedCheckoutOrders` lists only sessions that charged more than 0. Nothing reads a trial's first paid invoice for the public count.
2. `buildStripePriceCatalog` knows one product, the one of `STRIPE_PRICE_ID`. Team is sold on another product, so `listStripeReconciledRevenueEvents` drops Team charges.
3. The webhook's row has order id `cs_…`; the row built from the charge has `ch_…`. They share no id (a charge has no `invoice` field in this SDK, and a subscription session has no payment intent), so both are counted.

## How the figures are built today

- **Ledger:** the revenue file the webhook appends to. A **checkout row** is a Stripe row written for a completed Checkout Session (event `stripe_checkout_completed`, or `stripe_checkout_session_paid` from the session listing). The ledger's row has no buyer email; the listing's row has the session's.
- **Charge row:** what `buildStripeReconciledRevenueEvent` builds from a Stripe charge (event `stripe_charge_reconciled`, marked `metadata.stripeReconciled`).
- **Public paid-order count:** `countStripeVerifiedPaidOrdersLive` = ledger merged with `listStripeCompletedCheckoutOrders`. It counts groups that have a known amount above 0, so $0 rows never count. The result is cached for 10 minutes. The listing's status sets its `basis`: `ok` = `stripe_reconciled`, `partial` = `stripe_partial`, anything else = `ledger_only` (retried after 60 seconds; it never replaces a better cached value).
- **Billing summary:** `getBillingSummariesLive` = ledger and funnel records plus `listStripeReconciledRevenueEvents`, then drops Stripe rows whose known amount is 0. `revenue.paidOrders` counts rows; `revenue.external` groups rows that share an id and needs a buyer email.
- **Processes:** the hosted service computes each public count, billing summary and live dashboard in a new child process, so nothing kept in memory there survives to the next one.
- **Funnel records:** for a completed checkout the webhook also writes `paid` funnel records whose evidence is the session id. The summary and the public count derive a row from each, merge it into the ledger row of that session, and drop $0 ones.
- **Merging** (`mergeRevenueEvents`): an incoming row matches an existing one when they share an order key, payment intent id or charge id. A matching row marked `stripeReconciled` overwrites every field it carries: the buyer email is the incoming one else the existing one, the classification is internal if either is, else test if either is. Any other match leaves the existing row as it is.
- **Exclusions:** `classifyRevenueRecord` marks a row test (`livemode` false, test metadata, automated or synthetic buyer) or internal (owner or internal metadata). The public count and `revenue.external` leave those out; `revenue.paidOrders` includes them, as today.
- **Matching a charge to a plan:** `matchStripeInvoiceLine` runs only when a charge has `invoice`, which charges in this SDK version do not. `matchStripeChargeFromSubscriptions` compares the customer's subscription items with a catalog built from the current product's price list (`relatedPrices`).

## Plan

### 1. The price catalog knows every product checkout sells

Today `listStripeReconciledRevenueEvents` makes two price reads (`prices.retrieve(STRIPE_PRICE_ID)`, then that product's price list). Instead it makes one, `prices.list({ limit: 100 })`, which returns the account's active prices with their `product` and `lookup_key`. From it:

- the wanted ids are `STRIPE_PRICE_ID` and every non-empty id from `configuredCheckoutPrices()` (Pro monthly, Pro annual, Team monthly); any that the list does not hold is read by `prices.retrieve`, one at a time (only two Stripe reads may run at once);
- the Team price carrying `TEAM_SEAT_LOOKUP_KEY` is also wanted, because checkout falls back to it when the configured id is wrong. Reporting never calls `ensureTeamSeatPrice`, which can create prices.

`buildStripePriceCatalog(currentPrice, relatedPrices, extraPrices = [])` keeps a set `productIds`: the current product (`STRIPE_PRODUCT_ID`, else the current price's) plus the product of each other wanted price. The caller passes every wanted price, listed or retrieved, as `extraPrices`, so `productIds` is the current product plus their products; `relatedPrices` are the listed prices on those products. The existing `unavailable` return applies when `productIds` is empty. Both matchers test membership in that set. `matchStripeChargeFromSubscriptions` also treats `unit_amount` times the item's `quantity` (1 when absent) as an exact amount match, so a 2-seat Team charge of $48 matches without relying on its description; the description fallback stays.

The usual case is one read fewer than today, so the 3.5-second budget is not put under more pressure. A failed retrieve leaves the rest running and marks the result `complete: false`, status `partial`; the one exception is the configured Team id when the lookup-key price was found, which is ignored.

### 2. The session listing also returns converted trials

While reading sessions, `listStripeCompletedCheckoutOrders` keeps each completed subscription session with `amount_total` 0 (a trial, or a fully discounted first invoice: in both the first paid invoice is the first payment), by subscription id. If there is at least one, it reads `stripe.invoices.list({ status: 'paid', created: { gte: <oldest kept session.created> }, limit: 100 })`, newest first, within the same 5-second deadline and `maxPages` (5), through `withStripeReadSlot` and `withTimeout` with `{ timeout, maxNetworkRetries: 0 }` like the session pages. The subscription id of an invoice is `parent.subscription_details.subscription`, else `subscription`.

For each kept session it takes the earliest invoice of that subscription with `amount_paid` above 0 (the $0 trial invoice is skipped) and adds one row, but only if the invoices of that subscription were all read: the list ended, or the oldest invoice read has `created` no later than `session.created`. Otherwise a renewal could be dated as the first payment.

Row: `timestamp` = `status_transitions.paid_at`, else invoice `created`; `provider: 'stripe'`; `event: 'stripe_checkout_session_paid'`; `status: 'paid'`; `orderId` and `evidence` = session id; `customerId`, `customerEmail`, `livemode` from the session; `amountCents` = `normalizeInteger(invoice.amount_paid)`; `currency` = `normalizeCurrency(invoice.currency)`, upper case like a charge row's; `amountKnown: true`; `metadata` = the session's plus `sessionId`, `invoiceId`, `subscriptionId`, `convertedTrial: true`, `stripeReconciled: true`.

The invoice read runs only when the session pass did not throw, and has its own `try`. A failure, or an incomplete list, changes status `ok` to `partial`; the paid sessions already listed are kept.

One cache rule is added in both places a public count is kept: a `stripe_partial` result with a lower `allTime` than a kept value whose basis is not `ledger_only` does not replace it, the caller gets the kept value, and the read is retried after 60 seconds. The kept value may itself be `stripe_partial`: one paid row without a buyer identity is enough to label a good read that way. The places are `publicPaidOrdersCache` in `countStripeVerifiedPaidOrdersLive` (a server that counts in its own process) and `createPaidOrdersReader` in `scripts/metrics-real.js` (the hosted service, where every count runs in a new child process and only the parent keeps a value).

### 3. The billing summary gets converted trials from the same listing

Reconciliation by charge has a 3.5-second budget and times out in production, so the summary must not depend on it for a conversion. `getBillingSummariesLive` calls `listStripeCompletedCheckoutOrders` (injectable as `listStripeCheckoutOrdersFn`, 5-second deadline) after `await depthPromise`, its `finally` block and the `signal?.aborted` check, so the depth lookup no longer holds one of the two Stripe read slots. The call is in a `try`; a throw counts as `unavailable`. It keeps the rows with `metadata.convertedTrial` and puts them before the charge rows. On `partial` or `unavailable` it sets `reconciliation.complete` to false, and changes `status` to `partial` only if it was `ok`; `unconfigured` is ignored. After the listing it checks `signal?.aborted` again and throws the same `collection_timeout`, so no summary is computed for a caller that gave up.

This adds at most 5 seconds. The live dashboard's child job waits `CHILD_BILLING_WAIT_MS` (8000, set to cover the 6-second Stripe limit) before it falls back to local ledgers; it becomes 12000 in `scripts/live-dashboard.js`, and its comment is updated.

### 4. One payment, one order

In `mergeRevenueEvents`, when a charge row matches nothing by the current rules, pair it with a row that is: provider `stripe`, event starting `stripe_checkout`, without `metadata.chargeId`, with the same customer id, amount and currency, and a timestamp within 72 hours. Pick the closest in time.

`findCheckoutRowForCharge(merged, charge)` returns that row's index, or -1. The merged row is `{ ...charge, ...checkout }`, kept with `retainRevenueEvidence` over both rows as other merges are, with `identityEmails` the union of both and: `metadata` = checkout's then the charge's non-null values (so `chargeId`, `paymentIntentId`, `invoiceId`, `priceId`, `productId` come from the charge); `amountRefundedCents` from the charge; buyer email and internal/test classification combined as the current override does. So `orderId`, `evidence`, `event` and `timestamp` stay the checkout row's. A ledger row keeps its source and campaign, which sit in its `attribution` object; a converted row has none, so there the charge's `{ source: 'stripe_reconciled' }` applies. Charge metadata holds no attribution. Because it now has a `chargeId`, it cannot pair twice: two payments stay two orders. A monthly renewal is about 30 days later and never pairs.

### Walk-through: a 2-seat Team trial that converts

| Step | Rows | Public count | Summary |
| --- | --- | --- | --- |
| Trial starts | ledger `cs_1`, $0 | 0 | 0 ($0 row dropped) |
| Day 14, $48 paid | listing adds `cs_1` $48 (converted) | the $0 ledger row is already dropped, so the converted row is added: 1 | the converted row overwrites the $0 ledger row by order id before $0 rows are dropped: $48, dated at payment |
| Charge read succeeds | charge `ch_1` $48 | not used | pairs with `cs_1` (section 4): still 1 |
| Day 44 renewal | charge `ch_2` $48 | not counted | a second payment: `revenue.paidOrders` reads 2, as for any renewal today |

## Goals

- Every row of the problem table reads 1 public paid order and 1 summary paid order for the amount charged.
- Summary external orders read 1 for a converted trial (its row has the session's email). For a payment at checkout they read 1 when reconciliation by charge succeeds, which supplies the email; when it times out they read 0, as today.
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
- In a window that holds the payment but not the trial start, a converted row does not carry the trial's campaign.
- Both listings read at most 500 sessions and 500 invoices and then report `partial`.
- Refunds of a converted invoice are not subtracted in the public count, as for checkout sessions today.
- Buyers who paid at checkout still need reconciliation for an email in the summary; that is unchanged.
- A summary job takes 20 to 30 seconds and a caller queued behind it gets 503 after 40; up to 5 more seconds makes that somewhat more likely.
- A dashboard built in its own process (not hosted) still waits 4 seconds, so it may fall back to local ledgers more often when a Stripe key is set.
- While reads stay partial and lower, the public count keeps serving the higher kept value.
- A revert restores every figure: no stored row changes.

## Detailed Implementation Plan

All steps land in one change; a part of them can count a payment twice.

1. `buildStripePriceCatalog` and the two matchers (section 1).
2. `listStripeReconciledRevenueEvents`: the price reads (section 1).
3. `listStripeCompletedCheckoutOrders` and both cache rules (section 2).
4. `getBillingSummariesLive` and `CHILD_BILLING_WAIT_MS` (section 3).
5. `mergeRevenueEvents` with the helper `findCheckoutRowForCharge` (section 4).
6. Tests, run with `node --test tests/billing.test.js tests/metrics-real-endpoint.test.js tests/store-query-worker.test.js tests/owner-admin.test.js tests/checkout-funnel-bot-filter.test.js tests/live-dashboard-worker.test.js` (the last three exercise the changed functions and are expected to pass unedited). Fake charges have no `invoice` field, as in production.
   - For each of the four problem-table cases, assert separately the public count, `revenue.external.paidOrders`, `revenue.paidOrders` (each 1) and the booked amount; Team uses 2 seats, and its charge appears in the output of `listStripeReconciledRevenueEvents`.
   - With the configured Team price id wrong, a charge on the lookup-key price's product still reconciles.
   - With `listStripeReconciledRevenueEventsFn` rejecting, `getBillingSummariesLive` still gives a converted trial 1 paid order, 1 external order, the invoiced amount and `complete: false`.
   - The $0 trial invoice is skipped; with a renewal present the order keeps the first payment's date; a canceled trial with no paid invoice counts 0.
   - Owner and test-mode converted trials are left out of the public count and `revenue.external`.
   - A $0 ledger row, its funnel records and the converted row give exactly 1.
   - A paired row keeps source, campaign and `orderId`; two checkouts with two charges stay 2; a charge 30 days later stays separate.
   - A failed Team price read gives `partial` while Pro still reconciles; annual Pro on its own product matches.
   - A truncated invoice list emits nothing for a session it does not reach back to.
   - An invoice failure after a good count keeps the good public count, in `countStripeVerifiedPaidOrdersLive` and in the `createPaidOrdersReader` test in `tests/store-query-worker.test.js`, with a kept value that is `stripe_reconciled` and one that is `stripe_partial` (an unclassified row).
   - A caller that aborts during `listStripeCheckoutOrdersFn` gets `collection_timeout`.
   - `tests/metrics-real-endpoint.test.js`: give its $0 session a `subscription` id and its fake client `invoices`, and assert the listing status stays `ok`.

## Files

- `scripts/billing.js`
- `scripts/metrics-real.js`
- `scripts/live-dashboard.js`
- `tests/billing.test.js`
- `tests/metrics-real-endpoint.test.js`
- `tests/store-query-worker.test.js`
- `.changeset/count-converted-trials-once.md` (`"thumbgate": patch`: "Sales figures count a converted trial once, read Team charges, and no longer count one payment twice.")

<!-- design-review
verdict: GO
doc_sha256: 284035cf847b72a0aadb294612b5a8cd0ea586b0bef3edc68f19f83f75eb2e0f
author_run: session_01XTbxEWn8SUjMULHDANMApW
stamped_at: 2026-12-24T00:03:53Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-23-count-converted-trials-once/comprehension.md
report_sha256 comprehension: 3924b307f3a3a578ba780b162a991a0f771432132bec85decaa52794b9779f0c
review adversarial: docs/designs/reviews/2026-12-23-count-converted-trials-once/adversarial.md
report_sha256 adversarial: 5af300d9b216b39e2bc42d9de9555f55b0a747da7c0b3b2dfab3ae2894655707
review readiness: docs/designs/reviews/2026-12-23-count-converted-trials-once/readiness.md
report_sha256 readiness: a19ccc7de0ffffc3a2f62a1f62a70cf90505f73475eed6f9e079c10d2a8f5564
-->
