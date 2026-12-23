# Count converted trials once

Date: 2026-12-23. Author: Claude. Brief: `docs/designs/reviews/2026-12-23-count-converted-trials-once/concepts_brief.md`. Linear: AGENT-4180.

## Problem

ThumbGate sells subscriptions through Stripe Checkout. Both plans start with a 14-day trial, so checkout charges $0 and the money arrives later on an invoice. Three faults in `scripts/billing.js`, reproduced locally with a fake Stripe client:

1. **Converted trials are missing from the public paid-order count.** The webhook handles `checkout.session.*` and `customer.subscription.deleted` only, and `listStripeCompletedCheckoutOrders` lists only sessions that charged more than 0.
2. **Team charges never match reconciliation.** `buildStripePriceCatalog` knows one product, the one of `STRIPE_PRICE_ID` (Pro). Team is a different product, so `listStripeReconciledRevenueEvents` drops every Team charge. A converted Team trial is therefore missing from every figure.
3. **One payment counts as two orders.** The webhook's revenue row has order id `cs_…`; the reconciled charge row has `ch_…`. They share no id (this Stripe API version has no `invoice` on a charge, and a subscription session has no payment intent), so `revenue.paidOrders` and `revenue.bookedRevenueCents` count both. One $19 Pro payment read as 2 orders and $38.

## Goals

- A converted trial is one order in the public paid-order count and in the billing summary.
- A Team charge is reconciled like a Pro charge.
- A payment made at checkout is one order, not two.

## Non-goals

- Counting renewals as new orders in the public count.
- Recording invoice payments in the ledger, or sending them to GA or AI attribution.
- Changing prices, access, trials or any Stripe account setting.

## Plan

Terms. A *checkout row* is a revenue row written for a completed Checkout Session (event `stripe_checkout_completed`). A *charge row* is what `buildStripeReconciledRevenueEvent` builds from a Stripe charge (event `stripe_charge_reconciled`). Both carry the Stripe customer id, the amount and the currency.

### 1. Price catalog covers every plan sold

`listStripeReconciledRevenueEvents` also retrieves the Team price (`CONFIG.STRIPE_PRICE_ID_TEAM_MONTHLY`). `buildStripePriceCatalog` keeps a set `productIds` (the current product plus the Team price's product) and adds the Team price to `prices`. `matchStripeInvoiceLine` and `matchStripeChargeFromSubscriptions` test membership in that set. If the Team price cannot be read, Pro reconciliation still runs and the result is marked incomplete (`complete: false`, status `partial`), so no figure is reported as exact while Team charges may be missing.

### 2. Converted trials in the public count

In `listStripeCompletedCheckoutOrders`, while reading sessions, keep each completed subscription session with `amount_total` 0 by its subscription id. Only if there is at least one, list paid invoices (`stripe.invoices.list({ status: 'paid', limit: 100 })`, newest first, same deadline, at most `maxPages` pages). For each kept session take the earliest invoice of its subscription with `amount_paid` above 0 and add one event:

- `orderId` and `evidence`: the session id, so it is the same order as any ledger row for that checkout
- `amountCents`: `amount_paid`; `currency`: the invoice's
- `timestamp`: `status_transitions.paid_at`, else the invoice's `created`
- buyer email, `livemode` and `metadata`: from the session, so owner and test exclusion works as for other sessions; plus `invoiceId` and `subscriptionId`

The subscription id is read from `invoice.parent.subscription_details.subscription`, else `invoice.subscription`. If the invoice list fails, or has more pages than were read, the result's status is `partial` (never `ok`), and the count is reported as a lower bound.

### 3. One payment, one order

In `mergeRevenueEvents`, when a charge row matches no existing row by the current rules, pair it with a Stripe checkout row that has the same customer id, the same amount and currency, and a timestamp within 72 hours. Pick the closest in time. The merged row takes the charge's reconciliation fields but keeps the checkout row's `orderId`, `evidence` and event name, so funnel reconciliation still matches. It is marked `stripeReconciled`, so it cannot be paired again: two checkouts need two charges, and a second charge stays a second order.

72 hours covers Stripe's webhook retries, which is when a checkout row can be written well after its charge. A monthly renewal is about 30 days later and never pairs.

## Alternatives

- Handle `invoice.paid` in the webhook and write a revenue row. The better long-term record, and the place for GA and AI attribution at conversion. Not now: the webhook endpoint would need a new event subscription in the Stripe account, and past conversions would still need reading from Stripe.
- Map each charge to its session through the invoice payments API. Exact, but one or two extra Stripe calls per charge in a path that already times out in production.
- Treat the subscription id as a shared alias. Rejected: it would merge every renewal into the first order and book only one of their amounts.

## Risks and limits

- **Pairing is a match on customer, amount and time, not on an id.** If one customer makes two equal payments within 72 hours and the webhook recorded only one of them, that row can pair with the other charge. The order count stays right (two charges, one checkout row give two orders), only which row carries which date can differ.
- A checkout row whose customer id is not the Stripe customer id (no customer on the session) does not pair and is counted as before.
- The invoice list is read only when a $0 subscription session exists. It adds one Stripe call to the public count, which keeps its 5-second deadline and its 10-minute cache.
- Refunds of a converted invoice are not subtracted in the public count, the same as for checkout sessions today.
- The public count reads at most 500 sessions and 500 invoices; beyond that it reports a lower bound.
- A revert restores every figure, because no stored row changes.

## Detailed Implementation Plan

1. `buildStripePriceCatalog(currentPrice, relatedPrices, extraPrices)`: add `productIds`; update the two matchers.
2. `listStripeReconciledRevenueEvents`: retrieve the Team price in a `try`; on failure set `diagnostics.complete = false` and status `partial`.
3. `listStripeCompletedCheckoutOrders`: collect $0 subscription sessions, then the invoice pass above.
4. `mergeRevenueEvents`: the pairing fallback, in a small helper `findCheckoutRowForCharge(merged, charge)`.
5. Tests in `tests/billing.test.js` with a fake Stripe client: the four cases in the table above (each must end at 1 order with the charged amount), two purchases with two charges stay 2, a charge 30 days after a checkout row stays separate, and a failing invoice list reports `partial`.

## Files

- `scripts/billing.js`
- `tests/billing.test.js`
- `.changeset/count-converted-trials-once.md`
