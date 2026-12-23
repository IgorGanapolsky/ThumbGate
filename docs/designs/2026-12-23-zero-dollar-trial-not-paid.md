# A $0 trial checkout is not a paid order

Date: 2026-12-23. Author: Claude. Brief: `docs/designs/reviews/2026-12-23-zero-dollar-trial-not-paid/concepts_brief.md`.

## Problem

ThumbGate sells subscriptions through Stripe Checkout. Both plans, Team and Pro, start with a 14-day trial, so checkout charges $0. Stripe can still report such a session as `payment_status: "paid"` (seen on a live Team trial checkout on 2026-12-23). Code that reads only the status is wrong in two ways:

- The buyer: the server decides whether to send "trial" or "subscription" wording with `isProCardTrialSession(session)`, which is true only for Pro trials. A Team buyer's welcome email therefore did not say it was a trial.
- The owner: the checkout funnel count, the owner Money view and the paid-order counts treated the $0 checkout as a payment. In the revenue ledger (the file of payment records the Stripe webhook appends to) a $0 row has no buyer identity, so the summary counts it as an order of `unknown` origin. Any unknown order marks the public paid-order count incomplete (`basis: "stripe_partial"`).

## Goals

- A checkout that charged $0 is never counted as a paid order, a paying customer or revenue.
- A Team trial buyer gets trial wording in the welcome email and on the success page.
- A $0 ledger record does not make the public paid-order count incomplete.

## Non-goals

- Changing prices, trial length, or who gets a trial.
- Rewriting existing ledger rows.
- Recording later invoice payments in the revenue ledger (see Accepted trade-offs).

## Plan

One rule: money charged decides "paid", not `payment_status`.

1. `scripts/billing.js`: add `isTrialSession(session)`: true when `isProCardTrialSession(session)` is true, or when `metadata.planId` is `team` and `amount_total` is `0`. Pass it as `trialing` at the three places that send the welcome email: the two in `getCheckoutSessionStatus` and the one in `handleWebhook`. `computeTrialEndAt` and `resolveWebhookTrialEndAt` already treat every Team session as a 14-day trial and do not change.
2. `scripts/checkout-session-count.js`, `countSessions`: `nonCrawlerPaid` requires `payment_status === "paid"` and `amount_total !== 0`. A session with no `amount_total` field counts as before.
3. `scripts/billing.js`, `summarizeExternalRevenue`: records for one payment are grouped. A group that has at least one record with a known amount, and no known amount above zero, is skipped at the top of the loop, before it is classified as internal, test, external or unknown. It adds nothing to `paidOrders`, `amountUnknownOrders` or `excluded`. A group with a positive amount is counted with that amount, even if it also holds a $0 record. A group with no known amount is handled as before.
4. `scripts/owner-admin.js`: in `checkoutOutcome`, a completed $0 checkout is `completed_no_charge`, not `paid`. In `collectMoney`, the paid-checkout filter excludes `amount_total === 0`. A converted trial is still seen there through its active subscription and its `subscription_cycle` invoices.
5. `src/api/server.js`, `renderCheckoutSuccessPage`: a Team session with `amount_total === 0` is headed "Your team trial is ready.", otherwise "Your team plan is ready.".
6. `scripts/mailer/resend-mailer.js` renders Team wording from `trialing`; it needs no billing logic.

| Session or record | Welcome wording | Counted as paid |
| --- | --- | --- |
| Team trial, $0, status `paid` | Team trial | no |
| Pro trial, $0 | Pro trial | no |
| Team, charged above $0 | Team subscription | yes |
| Ledger group with $0 and a positive amount | not applicable | yes, the positive amount |
| Ledger group with no known amount | not applicable | as before (`amountUnknownOrders`) |

## Alternatives

- Mark Team trials in session metadata at creation, as Pro does with `proCardTrial`. Rejected for now: sessions opened before the deploy would lack the mark, so the amount check would be needed anyway.
- Stop writing $0 records to the ledger. Rejected: it loses the evidence that a trial started and does nothing for rows already written.
- Ask Stripe for the subscription's status before choosing wording. Rejected: an extra network call on a path where fulfilment must not wait.

## Accepted trade-offs

- A Team checkout that is $0 for another reason (a 100% promotion code, with the Team trial switched off by `THUMBGATE_TEAM_TRIAL=0`) would be given trial wording. No money moves either way.
- A converted trial's later charges are invoices, not checkout sessions. There is no `invoice.paid` handler, and the reconciler (`listStripeCompletedCheckoutOrders`) already skips $0 sessions, so ledger-based paid-order counts do not include converted trials. This was true before this change. It needs its own design and is reported to the owner as a follow-up.

## Detailed Implementation Plan

1. `scripts/billing.js`: add `isTrialSession` after `isProCardTrialSession`; use it for `trialing` at the three email call sites.
2. `scripts/billing.js`: in `summarizeExternalRevenue`, build the list of known-amount records first and `continue` when it is non-empty and has no amount above zero, before classification.
3. `scripts/checkout-session-count.js` and `scripts/owner-admin.js`: add the amount condition described in the Plan.
4. `src/api/server.js`: choose the Team headline by `amount_total`.
5. Tests: `tests/billing-webhook-email.test.js` (Team trial webhook sends `trialing: true`), `tests/checkout-session-count.test.js` ($0 `paid` session is not counted), `tests/owner-admin.test.js` (a $0 row is not a paid order, is not counted as unknown, and a group with a real charge is), `tests/mailer.test.js`.
6. No data migration. Rollback is a revert.

## Files

- `scripts/billing.js`
- `scripts/checkout-session-count.js`
- `scripts/owner-admin.js`
- `scripts/mailer/resend-mailer.js`
- `src/api/server.js`
- `tests/billing-webhook-email.test.js`
- `tests/checkout-session-count.test.js`
- `tests/owner-admin.test.js`
- `tests/mailer.test.js`
