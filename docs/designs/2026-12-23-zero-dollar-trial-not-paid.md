# A $0 trial checkout is not a paid order

Date: 2026-12-23. Author: Claude. Brief: `docs/designs/reviews/2026-12-23-zero-dollar-trial-not-paid/concepts_brief.md`.

## Problem

ThumbGate sells subscriptions through Stripe Checkout. Both plans, Team and Pro, start with a 14-day trial, so checkout charges $0. Stripe can still report such a session as `payment_status: "paid"` (seen on a live Team trial checkout on 2026-12-23). The server rightly uses that status to hand the buyer a key, but it also used it, or a ledger row's `status: "paid"`, to count money:

- A Team buyer's welcome email did not say it was a trial, because the only trial test, `isProCardTrialSession`, is true only for Pro.
- Sales figures counted the trial: the billing summary (paid orders, paid customers, funnel `paid` stage), the owner's Money view, the checkout funnel count, checkout depth, the success page's analytics (a telemetry "paid order" booked at $19 list price, and a GA `purchase`), and the Plausible purchase event.
- A $0 ledger row has no buyer identity, so the summary counted it as an order of `unknown` origin, which marks the public paid-order count incomplete (`basis: "stripe_partial"`).

## Goals

- A Stripe checkout that charged $0 adds nothing to any paid-order count, paid-customer count, revenue figure or purchase event listed in the Plan.
- This is about Stripe checkouts. A free GitHub Marketplace plan keeps its ledger row and its place in `revenue.paidOrders`, so it still reconciles with its funnel record; it is left out of external paid orders and the cohort Paid stage, on purpose, because nothing was paid.
- A $0 trial buyer still gets a key, the welcome email and the success page. A Team trial buyer gets trial wording.
- A $0 ledger record does not mark the public paid-order count incomplete.

## Non-goals

- Changing prices, trial length, or who gets a trial or a key.
- Rewriting existing ledger rows.
- Recording later invoice payments (see Risks and limits).

## Plan

Two questions that used one test are now separate:

- **Grant access** (unchanged): decided by `payment_status`, at the webhook's `paymentConfirmed`, `getCheckoutSessionStatus`'s `isPaid` and `verifyPaidCheckoutSession`. None of the three may read the amount, or trial buyers would get no key.
- **Count money**: decided by the amount charged. A missing amount counts as before.

Terms. The *revenue ledger* and the *funnel ledger* are append-only files the Stripe webhook writes. The webhook writes two funnel `paid` rows per session, and only `checkout_paid_confirmed` carries `metadata.amount`; the revenue row carries `amountCents` but no buyer identity. A revenue row has a *known amount* when `amountKnown` is true, `amountCents` is an integer and it has a currency. `groupRevenuePayments` puts rows that share an order, session, payment or charge id into one group.

| Where (`scripts/billing.js` unless named) | Change for a $0 checkout |
| --- | --- |
| `isTrialSession` (new): the three welcome-email calls in `getCheckoutSessionStatus` and `handleWebhook` | `trialing` is true for a Pro card trial, or `planId` `team` with `amount_total` 0 |
| `dropZeroAmountPaidEvents` (new): `loadResolvedRevenueEvents`, `getFunnelAnalytics`, `getBusinessAnalytics` | funnel `paid` rows whose session has `metadata.amount` 0 are ignored. Rows are matched on `evidence` (the Checkout Session id), never `metadata.sessionId`, which the webhook overwrites with the visitor's session id or null |
| `loadResolvedRevenueEvents`, after merging | Stripe rows with a known amount of 0 are dropped, which covers paid orders, paid customers, attribution and the dashboard |
| `summarizeExternalRevenue` | a group with a known amount and none above 0 is skipped before it is classified; a group with a positive amount counts that amount |
| `classifyCheckoutSessionDepth` | not `paid`; classified like any other unpaid session |
| `handleWebhook` | no Plausible "Purchase Completed" |
| `getCheckoutSessionStatus` | returns `noCharge: true` |
| `scripts/checkout-session-count.js`, `countSessions` | not counted in `nonCrawlerPaid` |
| `scripts/cohort-funnel.js`, `buildReport` | a row with a known amount of 0 does not reach the Paid stage |
| `scripts/owner-admin.js`, `checkoutOutcome` and `collectMoney` | `completed_no_charge`; not a paying checkout |
| `src/api/server.js`, `/success` | telemetry event `checkout_trial_page_view` instead of `checkout_success_page_view`; no GA `purchase` |
| `src/api/server.js`, success page script | does not send `checkout_paid_confirmed` when `noCharge`. `purchase_attribution` is still sent: it is the only chance to keep the buyer's first AI touch for a later payment, and `ai-referrer.js` ignores it until a success view exists |
| `src/api/server.js`, `renderCheckoutSuccessPage` | Team headline "Your team trial is ready." (charged: "Your team plan is ready.") |

Entitlement code reads the raw revenue ledger (`loadRevenueLedger`), not the resolved one, so the $0 row still shows that a Team trial exists. `computeTrialEndAt` already treats Team as a 14-day trial. The mailer already renders Team trial wording from `trialing`; this PR's other mailer edits (team setup steps) are not billing logic.

## Alternatives

- Write trials under a status or event other than `paid`. Rejected: rows already written would still need the read-time filter, and entitlement and funnel readers expect `paid`.
- Do not write $0 rows at all. Rejected: it loses the evidence that a trial started and breaks entitlement reads.
- Mark Team trials in session metadata at creation, as Pro does with `proCardTrial`. Rejected for now: sessions opened before the deploy lack the mark, so the amount check is needed anyway.
- Decide from the subscription's status in Stripe. Rejected: the webhook already reads the subscription for the trial end date, but that read is bounded to 2.5 s and may fail, and the amount is already on the session.

## Risks and limits

- **Access must not regress.** A wrong filter in a fulfilment gate would leave trial buyers without a key. Mitigation: those three gates are not edited, and a test asserts that the webhook gives a $0 trial a working key.
- **Reported numbers drop.** Figures that included trials now exclude them. That is the point. A revert restores every figure computed from the ledgers, because no stored row is changed. The events this change stops sending (`checkout_success_page_view`, GA `purchase`, `checkout_paid_confirmed`, the Plausible purchase) are not backfilled for trials that started while it was live.
- **Security and scale.** No new input, secret, endpoint or external call. The new filters are one pass over rows that are already read.
- **Purchase signals move from trial start to nowhere.** Pro and Team both start with a trial and convert by invoice, never through `/success`. So GA `purchase` (browser and server), `checkout_success_page_view`, and with it the AI-referrer paid orders and revenue, stop firing for normal subscriptions, including ones that later convert. They were reporting $0 trials as sales at list price. The trial start is still recorded as `checkout_trial_page_view`. Reporting the converted payment to GA and AI attribution belongs to the same follow-up as the counts below. Until then the "how did you hear" answer from a trial buyer is kept only in the raw self-reported tally.
- `scripts/dashboard.js` computes abandoned checkouts as starts minus paid orders, so a completed trial is counted there as not paid.
- **Converted trials are missing from checkout-based counts.** A later charge is an invoice, not a checkout session. There is no `invoice.paid` handler and the public count lists only sessions with an amount above 0, so it will not include a converted trial, and will now read complete while omitting it. The owner's Money totals do see it (active subscription and `subscription_cycle` invoices), but its channel table does not. No trial had converted on 2026-12-23. This needs its own design and is reported to the owner as a follow-up.
- A $0 subscription that is `active` for another reason (a 100% coupon) still counts as a subscriber in the Money view.
- A Team checkout that is $0 for another reason (a 100% code with `THUMBGATE_TEAM_TRIAL=0`) gets trial wording.
- Not changed: `scripts/stripe-checkout-diagnostic.js`, a read-only diagnostic (run by hand and by a workflow on pushes that touch billing), still reports Stripe's status, so its paid rate includes $0 sessions. `buildTrialActivationEmail`, the fallback used only with an injected transport, already words every Team email as a trial.
- Also not changed, and still showing a $0 trial as a completion: the raw funnel export read by `scripts/visitor-journey.js`; `scripts/checkout-follow-up.js`, which rightly stops chasing a trial buyer but labels the count "Paid"; the client event "Checkout Pro Success Page Confirmed"; the legacy `/webhook/stripe` subscriber counter; `scripts/external-customer-audit.js`, which counts $0 sessions in its paid totals and also reports them separately; and the diagnostic-order Plausible event, which needs a $0 diagnostic marked `paid` to fire.

## Detailed Implementation Plan

1. `scripts/billing.js`: add `isTrialSession` and `dropZeroAmountPaidEvents`; apply the rows of the table above.
2. `scripts/checkout-session-count.js`, `scripts/cohort-funnel.js` and `scripts/owner-admin.js`: add the amount condition.
3. `src/api/server.js`: gate the telemetry event, the GA purchase and `checkout_paid_confirmed`; choose the Team headline by `amount_total`.
4. Run after steps 1 to 3 and again after the tests are added: the test files listed below, all of which must pass.
5. Tests: `tests/billing.test.js` (a free Marketplace plan keeps `revenue.paidOrders` 1 with no unreconciled events, and 0 external paid orders), `tests/billing-webhook-email.test.js` (a $0 trial is fulfilled and appears in no sales total; Team trial sends `trialing: true`; no Plausible purchase for $0), `tests/cohort-funnel.test.js` (a $0 row is not Paid), `tests/api-server.test.js` (the $0 success page), `tests/owner-admin.test.js` (identity-less $0 row, and a group with a real charge), `tests/checkout-session-count.test.js`.
6. No data migration. Rollback is a revert.

The pull request that carries this change also edits Team onboarding copy. Those files are listed because they ship with it, and they hold no billing rule: the welcome email (`scripts/mailer/resend-mailer.js`) and the success page (`renderCheckoutSuccessPage`) replace the Pro steps for a Team buyer with `thumbgate team login`, `thumbgate team create`, `thumbgate team invite` (once per teammate, each code works once), `thumbgate team join <invite code>` and `thumbgate team push --all`; `tests/mailer.test.js` and `tests/billing-portal-routes.test.js` assert that copy.

## Files

- `scripts/billing.js`
- `scripts/checkout-session-count.js`
- `scripts/owner-admin.js`
- `scripts/cohort-funnel.js`
- `scripts/mailer/resend-mailer.js`
- `src/api/server.js`
- `tests/billing.test.js`
- `tests/billing-webhook-email.test.js`
- `tests/api-server.test.js`
- `tests/billing-portal-routes.test.js`
- `tests/checkout-session-count.test.js`
- `tests/cohort-funnel.test.js`
- `tests/owner-admin.test.js`
- `tests/mailer.test.js`

<!-- design-review
verdict: GO
doc_sha256: bc37928d4b110e83bf5fbd810affdcc718db450e127f7060bf2a14493a79440c
author_run: session_01XTbxEWn8SUjMULHDANMApW
stamped_at: 2026-12-23T22:19:55Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-23-zero-dollar-trial-not-paid/comprehension.md
report_sha256 comprehension: a9ad2497eeb4f7d9df73d701ac889aa0017940e846457175c0e3db52496dd753
review adversarial: docs/designs/reviews/2026-12-23-zero-dollar-trial-not-paid/adversarial.md
report_sha256 adversarial: 07fa114f554132dc97e50ea5138b8d23e2483ca5ad35bf21aa150292b00bf970
review readiness: docs/designs/reviews/2026-12-23-zero-dollar-trial-not-paid/readiness.md
report_sha256 readiness: 852b3dd4dd60e73c6a83cfb25266f4363ab6e7badcbfb3278b1b22b165b73e60
-->
