# Pro 14-day card trial, packaging from the 2026 pricing playbooks

Status: the code was prototyped before this review (the review is retroactive, the order is wrong for the design-review policy, and findings from it changed the code; nothing is merged). The change is a session-level Stripe flag in `scripts/billing.js`, plus copy. Author: the pricing thread. Date: 2026-12-21. Igor's order in the project chat on 2026-12-21: "steal their ideas" from four pricing sources, decide without asking.

## Terms

- **Card trial**: a Stripe Checkout subscription with `trial_period_days`. The buyer enters a card, pays $0 today, and is charged on day 14 unless they cancel. Team has used this since 1.92.0 (`teamTrial` in `scripts/billing.js`).
- **Local trial**: the 7 days of full Pro that a fresh CLI install gets on the buyer's own machine, no card (`TRIAL_DAYS` in `scripts/rate-limiter.js`). Unchanged here.
- **Feature Value Matrix**: Schematic's 2x2 of adoption against willingness to pay: Leaders (core paid value), Fillers (table stakes, keep free), Add-ons (niche, high value), Detractors (cut).
- **Checkout started**: a Stripe Checkout Session created for Pro (human or bot; the 12 "checkout views" are human-gated views of the `/checkout/pro` page, so started can exceed views through direct `/go/` links and retries).
- **Trial started**: a Pro Checkout Session that completes with `payment_status` `no_payment_required`. **Converted**: the first non-zero `invoice.paid` on that subscription, read in Stripe (the code has no `invoice.paid` handler). **Paid** in this doc always means converted, never trial started. Today's "0 paid" means no non-zero charge ever.
- **Activated install**: an install that produced a first blocked tool call (`first_block`). **Came back**: the same install id seen again on a later day. Installs, activations and returns are counted from the production telemetry (the 30-day revenue run); the PostHog 224 installs is a narrower window (2026-12-16 to 2026-12-21).
- **Learned rule, recall, lesson search**: a thumbs-down becomes a learned rule that warns on a matching retry; recall and lesson search read back past lessons. **Pro key**: the license key shown after checkout that unlocks Pro on the buyer's machine. **Team**: the $24-per-seat plan with shared rules and an owner audit log. **Protected file**: a path listed in `config/design-review-policy.json`, which is why this document exists. **Three different 7-day things**: the 7-day local trial, the 7-day refund after a first charge (counted from that charge, so from day 14 for a trial buyer), and the 7-day wording in the activation email, which is the pre-existing email for sessions that were charged up front. **Pilot**: a paid $500, 30-day, one-repo Team trial run by hand.
- **Sources** (all read 2026-12-21): Schematic, The pricing playbook for AI and SaaS (https://schematichq.com/book); Chargebee, Pricing AI agents playbook (https://blog.chargebee.com/blog/pricing-ai-agents-playbook/); Pricing.io, SaaS pricing models 2026 (https://www.pricingio.com/insights/saas-pricing-models-2026); NFX, AI pricing innovation (https://www.nfx.com/post/ai-pricing-innovation). The 25 to 35 percent against 4 to 6 percent trial benchmark is quoted from `docs/designs/2026-12-08-team-self-serve-trial-alerts.md` (Alternatives); it is the owner-supplied figure for Team, an unverified number that is not a Pro measurement; the plan does not depend on it being right.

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

1. **Pro starts with a 14-day card trial.** In `scripts/billing.js` the checkout session builder adds `proTrial` beside `teamTrial`: Pro, not a credit pack, `THUMBGATE_PRO_TRIAL` not `0`, and metadata `trial` not `0`, `false` or `no`. It sets `subscription_data.trial_period_days = 14` (fixed: a `trial_days` value in metadata cannot lengthen a Pro trial; checkout metadata is assembled by the server from the `/go/` route defaults and attribution fields, and the fix makes that question moot) with `missing_payment_method: cancel` (Stripe cancels a subscription whose trial ends with no card on file; the card is required here, so it is a safety net), for both monthly and annual cycles. `payment_method_collection` stays `always`, so the card is taken at checkout and charged on day 14. The Stripe submit text says "14-day free trial, then $19 per month (or $149 per year). Your card is charged on day 14. Cancel anytime before then." The trial opt-out is the same lever Team has (`trial=0` on the session metadata, or the server environment variable `THUMBGATE_PRO_TRIAL=0`, set on Railway without a deploy).
2. **The webhook and key path need no change.** A trial session completes as `checkout.session.completed` with `payment_status` `no_payment_required`; `scripts/billing.js` already treats that as paid for a subscription (Team relies on it) and provisions the key; `computeTrialEndAt` reads Stripe's `trial_end` and its fallback becomes 14 days for plan `pro` as well as `team`. The trial activation email says 14 days for a trialing Pro session and now states the day-14 charge and the cancel path in the visible body, not only the preheader.
3. **Copy.** `/checkout/pro` button: "Start 14-day free trial, then $19/mo" (annual: "$149/yr") in `src/api/server.js`; reassurance line "14 days free, $0 today". `public/pricing.html`: hero button "Try Pro free for 14 days", the price note, the Pro card button and its reassurance, the yearly link. The refund promise is kept for the first charge after the trial. The local 7-day no-card trial copy stays, worded as "install free: 7 days of full Pro on your machine".
4. **No new Stripe prices.** Existing monthly and annual Pro prices (`STRIPE_PRICE_ID_PRO_MONTHLY`, `STRIPE_PRICE_ID_PRO_ANNUAL`) are used; the trial is a session-level `subscription_data` field. The live $19 checkout stays intact if rolled back.
5. **Not in this change** (backlog): the CLI upgrade line that links to the trial, a re-engagement reason to come back, any Enterprise tier, SSO or SAML, SIEM export, zero data retention, compliance rule packs, a sales-led pilot rework.

Primary success metric is conversion (trial to first charge); trials started per 100 views is the leading signal and cannot alone mean success. Leading signal: trials started per 100 views of `/checkout/pro` (denominator: human page views; numerator: trial-started sessions, both from Stripe and the checkout page beacon). Baseline: 38 checkouts started, 0 converted. The diagnosis that the first payment is the barrier is a hypothesis: 38 started against 12 views includes bots and retries, and distinct buyers were not separated. Kill criterion: 30 days after the 20th trial start, if fewer than 3 of those trials converted (15 percent, below the 25 to 35 percent Team benchmark), set `THUMBGATE_PRO_TRIAL=0` and try a lower-priced first month next. Trials started in the last 14 days of a window cannot have converted yet and are excluded.

## Alternatives

- **Lower the price (for example $9).** Rejected: 38 buyers reached Stripe and 0 paid at $19; the barrier observed is paying first, and a lower price does not remove it. It also cannot be raised later without a visible increase (Pricing.io: buyers resist increases).
- **First-month discount code.** Rejected: Stripe refuses a discount together with the promotion-code box, and it still asks for payment today.
- **No-card trial for Pro.** Rejected: the CLI already gives 7 local days with no card; the card trial is the paid commitment step, and a card-required trial converts far better than a no-card one (the benchmark in the Team design doc, 25 to 35 percent against 4 to 6 percent).
- **Usage or credit pricing.** Rejected: no variable cost to pass on (Chargebee, Pricing.io both reserve it for real consumption cost).
- **Outcome pricing per blocked mistake.** Rejected: attribution is weak (NFX: only high autonomy plus high attribution fits), and a block is not a proven saved loss.
- **A 7-day card trial.** Rejected: 7 days is shorter than a typical week of agent work plus a day to see a block; 14 matches Team and one rule for both.
- **A $1 trial or first month.** Rejected as the first move: it still asks for payment at the step where 38 buyers left, and needs a new Stripe price. It becomes the next experiment only if this trial fails the kill criterion, because then card friction is no longer the explanation.
- **Annual-first presentation.** Kept as a later test: the yearly link stays under the monthly price.
- **Extend the local trial in exchange for an email.** Rejected for now: it adds no buyer commitment and the install does not return (1 in 78), so more local days do not create a payment moment.
- **Add an Enterprise tier page now.** Rejected: SSO, SIEM export, zero data retention and compliance packs are not shipped; claims must match the released build. They are build backlog.

## Files

Protected file this change edits, by exact path:

- `scripts/billing.js` (`proTrial`, trial days for Pro, Stripe submit text, `computeTrialEndAt`, trial activation email wording)

Other files: `src/api/server.js` (checkout interstitial button labels and reassurance line), `public/pricing.html` (copy), `scripts/revenue-observability-doctor.js` (the checkout-page check accepts the new button text); terms and refund copy at `/terms` need no edit (they state the 7-day first-charge refund, which still holds) and were read for this change, tests `tests/billing.test.js`, `tests/checkout-active-price-id.test.js`, `tests/checkout-bot-guard.test.js`, `tests/checkout-pro-confirmation-gate.test.js`, `tests/pricing-direct-checkout.test.js`, and `.changeset/pro-14-day-card-trial.md`.

## Detailed Implementation Plan

1. `scripts/billing.js`: in `computeTrialEndAt` read the session plan once and use 14 days for `team`, and for `pro` only when the session is `no_payment_required`. In `buildTrialActivationEmail` take a `trialing` flag (the three call sites pass `session.payment_status === 'no_payment_required'`) and use the 14-day Pro wording only for a trialing Pro session. `THUMBGATE_PRO_TRIAL=0` is authoritative for Pro (`proTrialKilled` stops any other trial flag). In the checkout payload builder add `proTrial` next to `teamTrial`, include it in `shouldStartTrial`, the 14-day default and the `trial_settings` clause, and give Pro its trial submit text using `PRO_MONTHLY_PRICE_DOLLARS` and `PRO_ANNUAL_PRICE_DOLLARS`.
2. `src/api/server.js`: change the two `ctaLabel` strings and the `cta-reassure` line in the Pro branch of the interstitial; all three read `THUMBGATE_PRO_TRIAL` and fall back to pay-now wording when it is `0`.
3. `public/pricing.html`: change the hero button, price note, Pro card button and reassurance, yearly link.
4. Tests: a trial payload with `trial_period_days` 14 and `missing_payment_method: cancel` for monthly and annual; opt-out by `trial=0` and by `THUMBGATE_PRO_TRIAL=0` has no `subscription_data` and keeps the refund text; the submit text names the price; the email subject says 14-day for Pro; the interstitial labels; the pricing page order test.
5. Verify: `node --test` on the touched files; `node scripts/check-congruence.js`; `node scripts/product-facts.js --check`; after deploy, `curl https://thumbgate.ai/checkout/pro` shows the trial label and a real Stripe Checkout Session created by the live button shows `$0.00 due today` and `14 days free` (opened in a browser, not paid).

## Rollout and rollback

Ships through the daily deploy. Rollback: set `THUMBGATE_PRO_TRIAL=0` on Railway (no deploy). The variable is authoritative for Pro: no trial starts even if a session asks for one, the `/checkout/pro` button, reassurance line and Stripe submit text all return to pay-now wording, and the activation email says the 7-day wording for sessions that were charged up front. The static copy on `/pricing` (the hero button, the Pro card, the price note) does not read the variable, so a full rollback also needs a revert PR; until it merges, `/pricing` says trial while checkout is pay-now, so the revert PR is opened in the same hour as the variable change. Existing paid Pro subscriptions are untouched. Risks: Stripe trial abuse by repeated cards (bounded: Pro is $19 and the key is the only asset); an unmonitored day-14 charge may surprise a buyer (the page, the Stripe text and the activation email all state it; the 7-day first-charge refund stays); a Pro key issued at trial start stays valid until the subscription ends (the same behaviour as Team). Accepted trade-offs, each with a follow-up: (a) a failed day-14 charge keeps the key until Stripe's retries end and `customer.subscription.deleted` fires, because the code has no `invoice.payment_failed` handler (follow-up PR); (b) Stripe's trial-ending reminder email is a Stripe dashboard setting, not code (operator follow-up; the page, the Stripe submit text and the activation email all state the day-14 charge); (c) the 7-day local trial and the 14-day card trial stack, so a person can have up to 21 days of full Pro, accepted because the local trial needs no key and the card step is the commitment signal; (d) abuse by new email plus new card is bounded only by the $19 price, with no per-card cap, accepted at this volume and revisited if trial starts exceed conversions by 10 to 1; (e) `computeTrialEndAt` mostly uses its 14-day fallback because a plain Checkout Session returns the subscription as an id, which only matters for the email's stated end date, and the fallback is correct for a 14-day trial.

<!-- design-review
verdict: GO
doc_sha256: ab1ca90bbf9fa38a94439ad12118e26947b638474ccc16b83f421a9b7a41d562
author_run: session_01XTbxEYGXFhtjnNdWxsCmxj
stamped_at: 2026-12-21T18:51:14Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-21-pro-14-day-card-trial/comprehension.md
report_sha256 comprehension: 3ea0dac08d7cee6b4e46feda749a04aa2c5eb20cf4a9f01df68172d97fa98266
review adversarial: docs/designs/reviews/2026-12-21-pro-14-day-card-trial/adversarial.md
report_sha256 adversarial: 41b8b3bddc8cc6289a1b6fb1e752d8d916504bbe695b842aaca6f22802d941b6
review readiness: docs/designs/reviews/2026-12-21-pro-14-day-card-trial/readiness.md
report_sha256 readiness: 69132ad7b37de041bb79a949b125b85511b7dce0f3be26bbb6f32f4c1fa237df
-->
