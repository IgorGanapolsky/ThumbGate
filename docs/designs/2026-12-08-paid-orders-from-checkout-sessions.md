# Count public paid orders from completed Checkout sessions

*   **Author:** Claude (project thread)
*   **Status:** In Review
*   **Date:** 2026-12-08

## Problem

PR #5873 added `paidOrders {allTime, last30Days, last7Days, basis, complete, asOf}` to the public `GET /v1/metrics/real`, as designed in `docs/designs/2026-12-08-public-paid-orders-count.md`. That design merged webhook ledger rows with `listStripeReconciledRevenueEvents`, because ledger rows carry no buyer identity and owner and test orders can only be excluded once identity is known. In production that reconciliation times out (the owner console reports `stripe_reconciliation_timeout` and the live endpoint returns `basis: ledger_only, complete: false`). The reconciler lists charges, then fetches one invoice or subscription list per charge, one at a time. So the public figure is never exact. The same design also dropped one-time pack checkouts (a review finding), which the reconciler cannot match.

## Goals

*   `paidOrders` can reach `complete: true` in production.
*   Owner, test (livemode false), unpaid, refunded and duplicate orders stay excluded; one-time checkouts are counted.
*   Stripe load stays bounded: one cached single-flight refresh, at most 5 list calls, 5 second deadline.

## Non-Goals

*   Changing the response shape, the basis table, the cache or the single-flight logic of the earlier design.
*   Counting subscription renewals as orders (renewal charges are not new orders; this was already ambiguous before).
*   Fixing the owner console's reconciliation timeout.

## Plan

Add `listStripeCompletedCheckoutOrders({deadline, stripeClient, maxPages})` in `scripts/billing.js`. It calls `stripe.checkout.sessions.list({limit: 100, status: 'complete'})` and pages with `starting_after`, up to `maxPages` (5) and the deadline. Each session whose `payment_status` is `paid` (or a subscription session with `no_payment_required`) becomes a revenue entry: provider `stripe`, status `paid`, `orderId` = session id, `customerEmail` from `customer_details.email`, `livemode`, `amount_total`, `currency`, `created`. The returned array carries a non-enumerable `reconciliation.status`: `ok` when every page was read, `partial` when the page cap or deadline stopped it (or an error happened after some rows), `unconfigured` or `unavailable` otherwise.

`countStripeVerifiedPaidOrdersLive` uses it as the default `reconcile`. The existing logic is unchanged: `ok` gives `basis: stripe_reconciled, complete: true`; `partial` gives `stripe_partial`; any other status or a throw gives `ledger_only`. The session entries are merged with the ledger rows by the existing `mergeRevenueEvents`, and `summarizeExternalRevenue` groups them by order id, so a webhook ledger row and its session count once and the session supplies the missing identity (an `external` classification wins over `unknown` for the same payment). `livemode: false` classifies as `test`. Refund state still comes from ledger rows.

Why this is exact enough: completed sessions are a small set (a few dozen to hundreds), so one to three list calls cover all of history, and a `status: complete` filter excludes the abandoned sessions that make up most of the 440+ created.

## Alternatives

*   **Raise the reconciler's timeout.** Rejected: it does N sequential calls per charge and the admin console already shows it timing out at 8 seconds per request.
*   **Paginate the reconciler's charge list.** Rejected: makes the slow path slower.
*   **Persist identity or a no-PII classification flag on the webhook ledger row.** Better long term, but it changes the billing write path and cannot fix existing rows.
*   **Use `payment_intents.list`.** Rejected: a payment intent has no buyer address or livemode-derived product context for a subscription's first invoice, so sessions are the right grain.

## Files

*   `scripts/billing.js`: add `listStripeCompletedCheckoutOrders`, make it the default reconcile source, export it.
*   `tests/metrics-real-endpoint.test.js`: add a test with a fake Stripe client (pages, test-mode, unpaid, one-time pack, page cap).
*   `.changeset/paid-orders-from-checkout-sessions.md`: patch release note.

## Risks and Mitigations

*   **Refunds are not on a session.** A fully refunded order is excluded only if a ledger row carries the refund state; otherwise it is still counted. Accepted: no refunds exist today, and the count is of orders paid.
*   **Page cap.** More than 500 completed sessions yields `partial` and a lower bound; the response says so through `complete: false`.
*   **Shared Stripe read slots.** Unchanged mitigation: one refresh per 10 minutes, single flight.

## Accepted trade-offs

*   Renewals are not counted as orders.
*   Refund exclusion depends on the ledger.

## Detailed Implementation Plan

1. Add the function next to `countStripeVerifiedPaidOrdersLive` and change its default `reconcile` argument to the new function. Export it.
2. Test with a fake client: page 1 (`has_more: true`) holds two external paid sessions (1 and 40 days old) and a `livemode: false` session; page 2 holds an unpaid session and a one-time (`mode: payment`) paid session. Expect 4 entries, status `ok`, counts `{allTime: 3, last30Days: 2, last7Days: 2}`, and through the live function `stripe_reconciled`, `complete: true`. A client that always reports `has_more` with `maxPages: 2` yields `partial`.
3. After merge and deploy, `curl https://thumbgate.ai/v1/metrics/real` must show `complete: true` and `basis: stripe_reconciled`; the count must match the owner console (0 paying customers today).
