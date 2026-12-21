# Pro 14-day card trial, packaging from the 2026 pricing playbooks

Status: design written with the change (the code diff is small and was prototyped first; this review is run against it). Author: the pricing thread. Date: 2026-12-21. Igor's order in the project chat on 2026-12-21: "steal their ideas" from four pricing sources, decide without asking.

## Terms

- **Card trial**: a Stripe Checkout subscription with `trial_period_days`. The buyer enters a card, pays $0 today, and is charged on day 14 unless they cancel. Team has used this since 1.92.0 (`teamTrial` in `scripts/billing.js`).
- **Local trial**: the 7 days of full Pro that a fresh CLI install gets on the buyer's own machine, no card (`TRIAL_DAYS` in `scripts/rate-limiter.js`). Unchanged here.
- **Feature Value Matrix**: Schematic's 2x2 of adoption against willingness to pay: Leaders (core paid value), Fillers (table stakes, keep free), Add-ons (niche, high value), Detractors (cut).
- **Started checkout**: a Stripe Checkout Session created; **paid** means an `invoice.paid` or a no-payment-required trial session.

## Problem

Thirty-day numbers from the 2026-12-21 revenue run: 361 installs, 78 activated, 1 activated install came back, 12 checkout views, 38 Pro Stripe checkouts started, 0 paid. Buyers reach Stripe and leave. Today's Pro checkout asks for $19 now with a 7-day refund as the only softener; the Team checkout already says "14-day free trial, $0 today". PostHog shows 224 installs and 2 pricing views from 2026-12-16 to 2026-12-21, so most installers never see pricing at all. Two causes, one fixable here:

1. The first payment is the barrier (fixable here: replace "pay $19 now" with "$0 today, 14 days free").
2. Installs do not return and see no upgrade moment (a separate follow-up PR for the CLI line; not part of this change).

## Plan

Decision, from the four sources Igor sent (read 2026-12-21):

- **Schematic (feature value matrix, 4-step playbook: transparency, trust, testability, time-to-value).** Testability and time-to-value say a buyer should test Pro before paying. Matrix placement for what is shipped today: Fillers (free): the local PreToolUse gates, the default Denied checks, local capture, the local dashboard, the first 3 active learned rules. Leaders (Pro): every learned rule kept active, recall, lesson search, exports. Leaders (Team): shared warn and deny rules, Slack or webhook alerts, hash-chained owner audit log. Add-ons not shipped (SSO or SAML, SIEM export, zero data retention, compliance packs): not sold, not listed; they go on the build backlog. Detractors: nothing to cut in this change.
- **Chargebee (hybrid: predictable base plus usage, credits, price floors from baseline cost).** ThumbGate's marginal cost per user is near zero (local CLI), so a usage meter or credits would add billing complexity for nothing. Keep the flat base price. No usage tail.
- **Pricing.io (2026: subscription for access, usage for consumption only where there is real variable cost; forecastable bills; review packaging quarterly).** Same conclusion: flat Pro $19 per month or $149 per year, flat Team $24 per seat. A forecastable bill is the product: the page states the day-14 charge and the cancel path. Review packaging again in 90 days against paid conversions.
- **NFX (do not make pilots free; frame value; pricing is a wedge, not a moat).** The $500 paid 30-day Team pilot and the Team card trial already follow this. The Pro card trial is a card-required trial, not a free pilot: the card is the commitment signal.

The change:

1. **Pro starts with a 14-day card trial.** In `scripts/billing.js` the checkout session builder adds `proTrial` beside `teamTrial`: Pro, not a credit pack, `THUMBGATE_PRO_TRIAL` not `0`, and metadata `trial` not `0`, `false` or `no`. It sets `subscription_data.trial_period_days = 14` with `missing_payment_method: cancel`, for both monthly and annual cycles. `payment_method_collection` stays `always`, so the card is taken at checkout and charged on day 14. The Stripe submit text says "14-day free trial, then $19 per month (or $149 per year). Your card is charged on day 14. Cancel anytime before then." The trial opt-out is the same lever Team has (`trial=0` on the session metadata, or the server environment variable `THUMBGATE_PRO_TRIAL=0`, set on Railway without a deploy).
2. **The webhook and key path need no change.** A trial session completes as `checkout.session.completed` with `payment_status` `no_payment_required`; `scripts/billing.js` already treats that as paid for a subscription (Team relies on it) and provisions the key; `computeTrialEndAt` reads Stripe's `trial_end` and its fallback becomes 14 days for plan `pro` as well as `team`. The trial activation email says 14 days for Pro.
3. **Copy.** `/checkout/pro` button: "Start 14-day free trial, then $19/mo" (annual: "$149/yr") in `src/api/server.js`; reassurance line "14 days free, $0 today". `public/pricing.html`: hero button "Try Pro free for 14 days", the price note, the Pro card button and its reassurance, the yearly link. The refund promise is kept for the first charge after the trial. The local 7-day no-card trial copy stays, worded as "install free: 7 days of full Pro on your machine".
4. **No new Stripe prices.** Existing monthly and annual Pro prices (`STRIPE_PRICE_ID_PRO_MONTHLY`, `STRIPE_PRICE_ID_PRO_ANNUAL`) are used; the trial is a session-level `subscription_data` field. The live $19 checkout stays intact if rolled back.
5. **Not in this change** (backlog): the CLI upgrade line that links to the trial, a re-engagement reason to come back, any Enterprise tier, SSO or SAML, SIEM export, zero data retention, compliance rule packs, a sales-led pilot rework.

Success metric: Pro Stripe sessions with `no_payment_required` (trials started) per 100 pricing or checkout views, read from Stripe; baseline is 0 paid from 38 started. Kill criterion: if after 30 days there are 20 or more trial starts and fewer than 3 paid conversions, set `THUMBGATE_PRO_TRIAL=0` and revisit (a lower-priced first month is the next experiment).

## Alternatives

- **Lower the price (for example $9).** Rejected: 38 buyers reached Stripe and 0 paid at $19; the barrier observed is paying first, and a lower price does not remove it. It also cannot be raised later without a visible increase (Pricing.io: buyers resist increases).
- **First-month discount code.** Rejected: Stripe refuses a discount together with the promotion-code box, and it still asks for payment today.
- **No-card trial for Pro.** Rejected: the CLI already gives 7 local days with no card; the card trial is the paid commitment step, and a card-required trial converts far better than a no-card one (the benchmark in the Team design doc, 25 to 35 percent against 4 to 6 percent).
- **Usage or credit pricing.** Rejected: no variable cost to pass on (Chargebee, Pricing.io both reserve it for real consumption cost).
- **Outcome pricing per blocked mistake.** Rejected: attribution is weak (NFX: only high autonomy plus high attribution fits), and a block is not a proven saved loss.
- **Add an Enterprise tier page now.** Rejected: SSO, SIEM export, zero data retention and compliance packs are not shipped; claims must match the released build. They are build backlog.

## Files

Protected file this change edits, by exact path:

- `scripts/billing.js` (`proTrial`, trial days for Pro, Stripe submit text, `computeTrialEndAt`, trial activation email wording)

Other files: `src/api/server.js` (checkout interstitial button labels and reassurance line), `public/pricing.html` (copy), `scripts/revenue-observability-doctor.js` (the checkout-page check accepts the new button text), tests `tests/billing.test.js`, `tests/checkout-active-price-id.test.js`, `tests/checkout-bot-guard.test.js`, `tests/checkout-pro-confirmation-gate.test.js`, `tests/pricing-direct-checkout.test.js`, and `.changeset/pro-14-day-card-trial.md`.

## Detailed Implementation Plan

1. `scripts/billing.js`: in `computeTrialEndAt` read the session plan once and use 14 days for `team` and `pro`. In `buildTrialActivationEmail` add `isCardTrial` (team or pro) for the preheader and use the 14-day Pro subject and headline for plan `pro`. In the checkout payload builder add `proTrial` next to `teamTrial`, include it in `shouldStartTrial`, the 14-day default and the `trial_settings` clause, and give Pro its trial submit text using `PRO_MONTHLY_PRICE_DOLLARS` and `PRO_ANNUAL_PRICE_DOLLARS`.
2. `src/api/server.js`: change the two `ctaLabel` strings and the `cta-reassure` line in the Pro branch of the interstitial.
3. `public/pricing.html`: change the hero button, price note, Pro card button and reassurance, yearly link.
4. Tests: a trial payload with `trial_period_days` 14 and `missing_payment_method: cancel` for monthly and annual; opt-out by `trial=0` and by `THUMBGATE_PRO_TRIAL=0` has no `subscription_data` and keeps the refund text; the submit text names the price; the email subject says 14-day for Pro; the interstitial labels; the pricing page order test.
5. Verify: `node --test` on the touched files; `node scripts/check-congruence.js`; `node scripts/product-facts.js --check`; after deploy, `curl https://thumbgate.ai/checkout/pro` shows the trial label and a real Stripe Checkout Session created by the live button shows `$0.00 due today` and `14 days free` (opened in a browser, not paid).

## Rollout and rollback

Ships through the daily deploy. Rollback: set `THUMBGATE_PRO_TRIAL=0` on Railway (instant, no deploy) to return to pay-now sessions; the page copy would still say trial, so the revert PR restores the copy as well. Existing paid Pro subscriptions are untouched. Risks: Stripe trial abuse by repeated cards (bounded: Pro is $19 and the key is the only asset); an unmonitored day-14 charge may surprise a buyer (the page, the Stripe text and the activation email all state it; the 7-day first-charge refund stays); a Pro key issued at trial start stays valid until the subscription ends (the same behaviour as Team).
