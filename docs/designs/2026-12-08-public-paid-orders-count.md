# Public paid-order count on /v1/metrics/real

*   **Author:** Claude (project thread)
*   **Status:** In Review (code written alongside the doc on PR #5873)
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

### Basis values and what a consumer may do with them

| `basis` | `complete` | Meaning | Consumer rule |
| --- | --- | --- | --- |
| `stripe_reconciled` | true | Stripe history was read in full and merged with the ledger | The numbers are exact. Report them. |
| `stripe_partial` | false | Stripe returned a full page (`has_more`), so only the newest 100 charges carry buyer identity; older ledger rows without identity are excluded | A lower bound. Say "at least N". |
| `ledger_only` | false | Reconciliation failed, timed out or Stripe is unconfigured; ledger rows alone are all `unknown` | Not a count. Never report it as zero. |
| `unavailable` | false | The route could not compute anything (values are null) | Not a count. |

`asOf` is the time the figure was computed (cached up to 10 minutes). "Paid order" means a succeeded paid Stripe checkout or charge for our price, deduplicated across webhook and reconciled records by order, charge and payment-intent ids; a subscription renewal charge counts as its own order. Windows use `timestamp > now - N days`.

Concurrency: one refresh is in flight at a time (concurrent requests await the same promise), and a refresh that ends in `ledger_only` never replaces a cached `stripe_reconciled` or `stripe_partial` value, so a transient Stripe failure serves the last good number. Public requests share the process-wide two-slot Stripe read limit with the owner console; with a 10 minute cache and a single flight, the public route makes at most one reconciliation per 10 minutes (per 60 seconds while degraded).

## Risks and Mitigations

*   **Stripe read slots shared with the owner console.** Mitigated by single flight and caching; residual risk is one 5 second slot hold every 10 minutes.
*   **Charge list is capped at 100.** Known limit of `listStripeReconciledRevenueEvents`. Once the account has more than 100 charges the basis becomes `stripe_partial` and the count is a lower bound until pagination is added. Accepted: today the account has far fewer, and the `complete` flag stops the figure being misread.
*   **Public disclosure.** Igor asked for exactly this (the coordinator relay for this thread says to expose a count on the public endpoint Carly reads). Only counts leave. At very low volume a 7 day count of 1 can be inferred as "one buyer this week"; accepted, no identity can be derived from it.
*   **Misreading a degraded zero.** Mitigated by the `complete` flag and the consumer rule above.

## Accepted trade-offs

*   Pagination of the Stripe charge list is out of scope here; the `stripe_partial` basis is the honest answer until it exists.
*   The live zero check after merge cannot prove the reconciled path counts a real purchase, because there is none yet; the unit test covers a reconciled charge being counted, and the check after merge also requires `complete: true`.

## Alternatives

*   **Ledger rows only.** Rejected: always zero for real purchases, see above.
*   **Persist the buyer identity in the webhook ledger.** Rejected: puts personal data in a stored file and changes the billing write path, a larger and riskier change than a read-only count.
*   **Treat `unknown` as external.** Rejected: owner test purchases carry no identity in the ledger and would be counted as customers.
*   **Authenticated endpoint only.** Rejected: Carly's workflow is python-only against the public URL and cannot hold an owner or API key (her daily brief already reads `/v1/metrics/real` anonymously).
*   **Cache-only endpoint refreshed by a background job.** Considered; the 10 minute single-flight cache gives the same Stripe load without adding a scheduler.
*   **Store a no-PII `external|internal|test` flag on the ledger row at webhook time.** Better long term, but it changes the billing write path and cannot fix existing rows; out of scope for a read-only count.

## Files

*   `scripts/billing.js`: add the two functions and export them.
*   `src/api/server.js`: import the live function, add `readPublicPaidOrderCounts`, add `paidOrders` to the `/v1/metrics/real` response.
*   `tests/metrics-real-endpoint.test.js`: endpoint shape test, ledger-only fallback test and the counting rules test.
*   `.changeset/public-paid-orders-count.md`: patch release note.

## Detailed Implementation Plan

1. In `scripts/billing.js` next to `summarizeExternalRevenue`, add the pure counter and the cached live counter described in Plan. Export both from `module.exports`.
2. In `src/api/server.js` import `countStripeVerifiedPaidOrdersLive`, define `readPublicPaidOrderCounts` (try/catch, nulls plus `basis: unavailable` on error) and place `paidOrders: await readPublicPaidOrderCounts()` before `byEventType` in the response object.
3. Tests. Counting rules: fixture rows A1 (1 day old), A1 duplicate, B2 (20 days), C3 (90 days), an owner-address row, a fully refunded row and a non-Stripe row yield `{allTime:3,last30Days:2,last7Days:1}` (A1 deduped, owner, refunded and non-Stripe dropped). Live function: two reconciled charges (1 and 40 days old) give `2/1/1`, `stripe_reconciled`, `complete: true`; two concurrent calls make one `reconcile` call; a failing refresh after expiry keeps the last good value; a cold failing call gives `ledger_only` and `complete: false`; a `partial` status gives `stripe_partial` with the reconciled charge counted. Endpoint: the response has exactly `allTime`, `last30Days`, `last7Days`, `basis`, `complete`, `asOf`.
4. Verify after merge with `curl https://thumbgate.ai/v1/metrics/real`: `paidOrders` is present, and while the owner console shows 0 paying customers the counts are 0. If `complete` is false the zero proves nothing and the reason (unconfigured, partial) is reported instead.

## Open Questions

*   None blocking. Publishing the unverified-success reason codes is a separate change.

<!-- design-review
verdict: GO
doc_sha256: 18e58cd07f92484f32f0b2bb4ad150efd3e590656ddc3c8aa29dfee6ca838819
author_run: session_01XTbxEYdiiWdexS4jRqmfN8
stamped_at: 2026-12-08T14:01:53Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-08-public-paid-orders-count/comprehension.md
report_sha256 comprehension: 0aee02bd48880ce9a10f4285ae75a79072b3ca9d2e0d5c702666c55fcf12bb1c
review adversarial: docs/designs/reviews/2026-12-08-public-paid-orders-count/adversarial.md
report_sha256 adversarial: a2cae0a4bee22d9684aa1985b4d513cb6c6d9dcafa159c8db627669906b2998f
review readiness: docs/designs/reviews/2026-12-08-public-paid-orders-count/readiness.md
report_sha256 readiness: 4bda6ed57bc19cbf41702f19ca7a9c2da5de8af8f15edd327814af25fe725ed6
-->
