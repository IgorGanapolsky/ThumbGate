# Public paid-order count on /v1/metrics/real

*   **Author:** Claude (project thread)
*   **Status:** Proposed
*   **Date:** 2026-12-08

## Problem

Carly's daily revenue brief reads the public endpoint `GET /v1/metrics/real`. That endpoint reports installs and funnel events but no paid orders, so the brief cannot say whether anyone has paid. The owner console (`/admin`) has the figure, but it needs an owner login that Carly does not have. We need a paid-order count on the public endpoint that is exact, safe to publish, and cannot be inflated by owner, test, refunded or duplicate payments.

## Goals

*   Add `paidOrders: { allTime, last30Days, last7Days, basis }` to `/v1/metrics/real`.
*   Count only Stripe orders that Stripe confirms, excluding owner, test, fully refunded and duplicate payments.
*   Expose a count and a `basis` label only: no amounts, buyer addresses, customer ids or session ids.

## Non-Goals

*   Revenue amounts, MRR or customer lists on the public endpoint.
*   Counting GitHub Marketplace, PayPal or other providers.
*   Changing checkout, the webhook, or how the ledger is written.

## Plan

1. `countStripeVerifiedPaidOrders({now, env, entries})` (sync, pure): keep entries with provider `stripe` and status `paid`, split them into 30-day and 7-day windows by `timestamp`, and count each set with the existing `summarizeExternalRevenue`. That function already dedupes by order, charge and payment-intent aliases, drops fully refunded orders, and excludes records classified `internal`, `test` or `unknown` (no buyer identity evidence).
2. `countStripeVerifiedPaidOrdersLive({now, reconcile})` (async): call `listStripeReconciledRevenueEvents` with a 5 second deadline, merge its charges (they carry the buyer identity and livemode flag) with `loadResolvedRevenueEvents()` through `mergeRevenueEvents`, then run step 1. `basis` is `stripe_reconciled`. If reconciliation throws or reports a status other than `ok`, merge only the ledger and set `basis: ledger_only`. The result is cached for 10 minutes (60 seconds for `ledger_only`) so a public endpoint cannot be used to hammer Stripe.
3. The route awaits the live function inside a try/catch; on any error it returns nulls with `basis: unavailable`. The endpoint never fails because Stripe is slow.

Why reconciliation: the first cut counted ledger rows only. Webhook rows carry no buyer identity, so `summarizeExternalRevenue` classified every one `unknown` and the count would stay at zero after real purchases (found by an automated review on the PR). Reconciled charges supply the identity the classifier needs.

## Alternatives

*   **Ledger rows only.** Rejected: always zero for real purchases, see above.
*   **Persist the buyer identity in the webhook ledger.** Rejected: puts personal data in a stored file and changes the billing write path, a larger and riskier change than a read-only count.
*   **Treat `unknown` as external.** Rejected: owner test purchases carry no identity in the ledger and would be counted as customers.
*   **Authenticated endpoint only.** Rejected: Carly's workflow is python-only against the public URL and cannot hold an owner or API key.

## Files

*   `scripts/billing.js`: add the two functions and export them.
*   `src/api/server.js`: import the live function, add `readPublicPaidOrderCounts`, add `paidOrders` to the `/v1/metrics/real` response.
*   `tests/metrics-real-endpoint.test.js`: endpoint shape test, ledger-only fallback test and the counting rules test.
*   `.changeset/public-paid-orders-count.md`: patch release note.

## Detailed Implementation Plan

1. In `scripts/billing.js` next to `summarizeExternalRevenue`, add the pure counter and the cached live counter described in Plan. Export both from `module.exports`.
2. In `src/api/server.js` import `countStripeVerifiedPaidOrdersLive`, define `readPublicPaidOrderCounts` (try/catch, nulls plus `basis: unavailable` on error) and place `paidOrders: await readPublicPaidOrderCounts()` before `byEventType` in the response object.
3. Tests: a fixture with a duplicate order id, an owner address, a fully refunded order, a non-Stripe provider and orders 1, 20 and 90 days old yields `{allTime:3,last30Days:2,last7Days:1}`; the live function with a throwing `reconcile` returns `basis: ledger_only`; the endpoint returns exactly the four keys.
4. Verify after merge with `curl https://thumbgate.ai/v1/metrics/real` and read `paidOrders`. The owner console shows 0 paying customers today, so the live value must be 0 with basis `stripe_reconciled`.

## Open Questions

*   None blocking. Publishing the unverified-success reason codes is a separate change.
