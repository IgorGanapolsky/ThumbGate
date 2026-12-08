# Count public paid orders from completed Checkout sessions

*   **Author:** Claude (project thread)
*   **Status:** In Review
*   **Date:** 2026-12-08

## Problem

PR #5873 added `paidOrders {allTime, last30Days, last7Days, basis, complete, asOf}` to the public `GET /v1/metrics/real`, as designed in `docs/designs/2026-12-08-public-paid-orders-count.md`. That design merged webhook ledger rows with `listStripeReconciledRevenueEvents`, because ledger rows carry no buyer identity and owner and test orders can only be excluded once identity is known. In production that reconciliation times out (the owner console reports `stripe_reconciliation_timeout` and the live endpoint returns `basis: ledger_only, complete: false`). The reconciler lists charges, then fetches one invoice or subscription list per charge, one at a time. So the public figure is never exact. The same design also dropped one-time pack checkouts (a review finding), which the reconciler cannot match.

## Goals

*   `paidOrders` can reach `complete: true` in production.
*   Owner (an address in `THUMBGATE_OWNER_EMAILS`), test (livemode false), unpaid, zero-amount (trial or 100% off) and duplicate orders are excluded; one-time checkouts are counted. Refunds are NOT subtracted (see Risks): `complete: true` means every completed paid session was counted, not that refunds were netted.
*   Stripe load stays bounded: one cached single-flight refresh, at most 5 list calls, 5 second deadline.

## Non-Goals

*   Changing the response shape, the basis table, the cache or the single-flight logic of the earlier design.
*   Counting subscription renewals as orders (renewal charges are not new orders; this was already ambiguous before).
*   Fixing the owner console's reconciliation timeout.

## Plan

Add `listStripeCompletedCheckoutOrders({deadline, stripeClient, maxPages})` in `scripts/billing.js`. It calls `stripe.checkout.sessions.list({limit: 100, status: 'complete'})` and pages with `starting_after`, up to `maxPages` (5) and the deadline. A completed session can still be unpaid (asynchronous payment methods), so each session is kept only when `payment_status` is `paid` (or a subscription session with `no_payment_required`) and `amount_total` is greater than zero, which drops trials and 100%-off sessions. A kept session becomes a revenue entry: provider `stripe`, status `paid`, `orderId` = session id, `customerEmail` from `customer_details.email`, `livemode`, `amount_total`, `currency`, `created`. The returned array carries a non-enumerable `reconciliation.status`: `ok` when every page was read, `partial` when the page cap or deadline stopped it (or an error happened after some rows), `unconfigured` or `unavailable` otherwise.

`countStripeVerifiedPaidOrdersLive` uses it as the default `reconcile`. The existing logic is unchanged: `ok` gives `basis: stripe_reconciled, complete: true`; `partial` gives `stripe_partial`; any other status or a throw gives `ledger_only`. The session entries are merged with the ledger rows by the existing `mergeRevenueEvents`. The Stripe webhook writes its ledger row with `orderId` equal to the session id (`stripe_checkout_completed`), so the two match and `summarizeExternalRevenue` counts the payment once; it classifies every record of a payment and takes the first of internal, test, external, unknown, so the session's `external` wins over the ledger row's `unknown`. `livemode: false` classifies as `test`, and an address listed in `THUMBGATE_OWNER_EMAILS` (set in production) classifies as `internal`; both are excluded. Gate to `complete`: if any paid Stripe ledger row matches no listed session (for example an order recorded by the webhook but not returned as a completed paid session), it stays `unknown`, and the existing rule in `computePublicPaidOrders` demotes the basis to `stripe_partial`, so the figure reads as a lower bound rather than being silently complete.

Why this is exact enough: completed sessions are a small set (a few dozen to hundreds), so one to three list calls cover all of history, and a `status: complete` filter excludes the abandoned sessions that make up most of the 440+ created.

## Alternatives

*   **Raise the reconciler's timeout.** Rejected: it does N sequential calls per charge and the admin console already shows it timing out at 8 seconds per request.
*   **Paginate the reconciler's charge list.** Rejected: makes the slow path slower.
*   **Persist identity or a no-PII classification flag on the webhook ledger row.** Better long term, but it changes the billing write path and cannot fix existing rows.
*   **Use `payment_intents.list`.** Rejected: a payment intent carries no buyer address (only an optional receipt address) and subscription payments are invoices without one, so sessions are the right grain.

## Files

*   `scripts/billing.js`: add `listStripeCompletedCheckoutOrders`, make it the default reconcile source, export it.
*   `tests/metrics-real-endpoint.test.js`: add a test with a fake Stripe client (pages, test-mode, unpaid, one-time pack, page cap).
*   `.changeset/paid-orders-from-checkout-sessions.md`: patch release note.

## Risks and Mitigations

*   **Refunds are not subtracted.** The webhook ledger row never records refunds (only the retired charge reconciler did), and a session carries none, so a refunded order is still counted. Options were expanding `payment_intent.latest_charge` (does not cover subscription sessions, whose payments are invoices) or a `charge.refunded` webhook handler (a billing write-path change); both are out of scope. The field therefore counts orders paid, not net of refunds, and the doc and changeset say so. Today there are zero paid orders.
*   **Page cap.** More than 500 completed sessions yields `partial` and a lower bound; the response says so through `complete: false`.
*   **Shared Stripe read slots.** Unchanged mitigation: one refresh per 10 minutes, single flight.

## Accepted trade-offs

*   Renewals are not counted as orders.
*   Refunds are not netted out (see Risks).
*   Owner exclusion depends on `THUMBGATE_OWNER_EMAILS` being set and the owner buying with a listed address; a live-mode owner purchase with another address would be counted.

## Detailed Implementation Plan

1. Add the function next to `countStripeVerifiedPaidOrdersLive` and change its default `reconcile` argument to the new function. Export it.
2. Test with a fake client: page 1 (`has_more: true`) holds paid sessions ext1 (1 day old) and ext2 (40 days old) and a `livemode: false` session; page 2 holds an `unpaid` session (a completed but unpaid session, which the fake client returns even though the real filter is `status: complete`) and a paid one-time (`mode: payment`) pack session 3 days old. Expect 4 entries (the unpaid one is dropped), status `ok`, and counts `{allTime: 3, last30Days: 2, last7Days: 2, unclassified: 0}` (ext1 and the pack are within 7 days, ext2 is 40 days old so only in `allTime`, and the test-mode session is excluded). Merge path: add ledger rows for ext1, the test session and an orphan order; expect `allTime: 3` (each payment counted once) and `unclassified: 1` (the orphan). A zero-amount session yields no entry. Through the live function the result is `stripe_reconciled`, `complete: true`; a client that always reports `has_more` with `maxPages: 2` yields `partial`.
3. After merge and deploy, `curl https://thumbgate.ai/v1/metrics/real` must show `complete: true` and `basis: stripe_reconciled`; the count must match the number of paid external orders in Stripe (the owner console shows 0 paying customers and 0 paid orders today).

<!-- design-review
verdict: GO
doc_sha256: ea439b98716e9065a940eb6f0ee08e31978fe49508d25f87e40aaf87073ac981
author_run: session_01XTbxEYdiiWdexS4jRqmfN8
stamped_at: 2026-12-08T14:47:58Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-08-paid-orders-from-checkout-sessions/comprehension.md
report_sha256 comprehension: 4ced614a38e029f5068702841e3c80b57b29e2db67add88759e9fb9a09f535c4
review adversarial: docs/designs/reviews/2026-12-08-paid-orders-from-checkout-sessions/adversarial.md
report_sha256 adversarial: 3ccf27fb23c5a9bee2e5657690f5f4b8c1579188fb2e70227b6d8a05d0915ed5
review readiness: docs/designs/reviews/2026-12-08-paid-orders-from-checkout-sessions/readiness.md
report_sha256 readiness: 7395fad1ce82fbd5a603ca3155d31458ccda24ed461793e39ef87a2b6c589cf5
-->
