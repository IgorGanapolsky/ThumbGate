# Team seat price warmup, single-flight creation and trial-aware checkout copy

Status: follow-up to `docs/designs/2026-12-08-team-self-serve-trial-alerts.md`, written after the code (the design review ran after the code, so it checks the doc against the finished change). Author: the team-sync thread. Date: 2026-12-08.

## Problem

Team checkout charges a $24 per seat monthly price that is found by Stripe lookup key `thumbgate_team_seat_24_monthly`. When the key is missing, `ensureTeamSeatPrice` in `scripts/billing.js` creates the price on the first buyer's click. Three defects remain after the first Team release (Plan bullets 1, 2 and 3 to 4 fix defects 1, 2 and 3):

1. The first buyer waits on price creation, and a Stripe failure at that moment breaks the first checkout.
2. Two overlapping calls (a warmup and an early checkout, or two checkouts) both miss the cache and the lookup, and both call `prices.create` with `transfer_lookup_key: true`. Stripe moves the key to the newer price instead of rejecting the second create, so the duplicate-key handler never runs and subscriptions can split across two active $24 prices.
3. When the operator sets `THUMBGATE_TEAM_TRIAL=0`, billing creates the Team session without `trial_period_days` and charges at checkout, but the checkout confirm page still says "14-day free trial" and "charged on day 14".

## Plan

- Warm the price when the hosted server starts: `warmTeamSeatPrice()` (exported from `scripts/billing.js`) is called from `startServer` in `src/api/server.js` when `RAILWAY_ENVIRONMENT_NAME` is `production` (set by Railway on the production environment only, so preview and staging deploys never create prices) or `THUMBGATE_TEAM_PRICE_WARMUP=1` (explicit opt-in for self-hosts) is set, never when `NODE_TEST_CONTEXT` is set, so tests cannot reach a live Stripe catalog. Failure only logs a warning; checkout still falls back to creating the price lazily.
- Make creation single-flight per process: `ensureTeamSeatPrice` returns the cached id, else one shared in-flight promise that wraps `ensureTeamSeatPriceOnce`; the promise is cleared in `finally`, so a failure can be retried.
- Converge across replicas: after creating, list the lookup key again and use whichever active, correctly priced price holds it now (Stripe moves the key to the newest price). If the read fails, returns nothing or returns a price that fails `isRightPrice`, the process keeps the price it created. The cached id expires after 5 minutes (`TEAM_SEAT_PRICE_TTL_MS`) and is then re-resolved from the lookup key, so a replica that cached a loser id switches to the key holder within 5 minutes. The guarantee is eventual: for at most 5 minutes two replicas may hand out different $24 prices. Both are valid $24/month prices, so billing amounts are identical; entitlement keys on the subscription and its seat count in the revenue ledger, not on the price id.
- Make the Team confirm page honest: `resolveCheckoutIntentPlanView` in `src/api/server.js` reads the operator kill switch `THUMBGATE_TEAM_TRIAL !== '0'`, the kill-switch half of billing's `teamTrial` condition (billing also honours a per-request `trial=0` or explicit trial days; the confirm page offers neither, so the kill switch is the only input the page can see), and switches the title, blurb, unit and button to "Pay $N/mo with Stripe" when the trial is off.
- Add `blurb` to the Team plan view so the confirm interstitial can show the trial and cancel terms.

## Alternatives

- Create the price only in the bootstrap script (`scripts/stripe-bootstrap-saas-catalog.js`): rejected, the bootstrap workflow's repo secret is invalid today, so the runtime path must work.
- A cross-process lock (Stripe idempotency key or a database row): rejected as heavy for a one-time creation; the post-create re-read converges the replicas, and the key always resolves to one active price.
- Hide the trial copy by deleting the toggle: rejected, the toggle is the operator's kill switch for the trial.

## Files

- `scripts/billing.js` (`ensureTeamSeatPrice`, `ensureTeamSeatPriceOnce`, `warmTeamSeatPrice`, test export `_resetTeamSeatPriceCache`)
- `src/api/server.js` (`resolveCheckoutIntentPlanView`, the interstitial blurb, the startup warmup)
- `tests/billing.test.js` (overlapping calls create the price once)
- `tests/seasonal-offer.test.js` (Team stub now returns the $24 amount)
- `.changeset/team-price-warmup.md`

## Detailed Implementation Plan

1. In `scripts/billing.js`, rename the existing body to `ensureTeamSeatPriceOnce(stripe)` and add a thin `ensureTeamSeatPrice(stripe)` that returns `cachedTeamSeatPriceId` or `teamSeatPriceInFlight ||= ensureTeamSeatPriceOnce(stripe).finally(clear)`.
2. At the end of `ensureTeamSeatPriceOnce`, before caching, call `prices.list({ lookup_keys: [TEAM_SEAT_LOOKUP_KEY], active: true, limit: 1 })` inside try/catch; if the holder passes `isRightPrice` (active, 2400 cents, usd, monthly), use it instead of the created price.
3. Export `warmTeamSeatPrice` (returns null with no `STRIPE_SECRET_KEY`) and `_resetTeamSeatPriceCache`.
4. In `src/api/server.js`, compute `trialOn` in the Team branch of `resolveCheckoutIntentPlanView` and use it for title, blurb, unit and `ctaLabel`.
5. In `startServer`'s `listen` callback, call `warmTeamSeatPrice().catch(warn)` behind the environment guard above.
6. Test: three overlapping `_ensureTeamSeatPrice` calls with a stub whose `list` and `create` yield to the event loop must call `create` exactly once and return one id (`tests/billing.test.js`); the seasonal-offer Team stub amount is 2400.

## Goals and non-goals

Goals: the first Team buyer never waits on price creation; at most one Team price is created per process; the confirm page never promises a trial that billing will not apply. Non-goals: the trial wording on `public/pricing.html`, `public/pro.html`, `public/pilot.html` and the welcome email stays as is, because `THUMBGATE_TEAM_TRIAL=0` is an emergency switch that is off by default, not a supported mode; an idempotency key or cross-replica lock; a timeout on Stripe calls (unchanged from before).

## Risks

- The warmup makes 2 to 7 Stripe calls at boot, once, production only; a failure only logs.
- A Team price archived by hand is re-resolved within 5 minutes.
- The duplicate-key `catch` after `prices.create` is kept as a harmless guard: Stripe does not reject with `transfer_lookup_key`, but a lookup-key error from another path still lands in a re-read.

## Accepted trade-offs

- Two replicas booting in the same second can each create a price; the re-read and the 5-minute expiry make them converge on the key holder. The loser's price stays active and may carry a few early subscriptions; it bills the same $24, and archiving it is manual (Stripe dashboard, Products, ThumbGate Team).

<!-- design-review
verdict: GO
doc_sha256: ed6378cd941476ae3cf612bd6646a204fc5aa270c53bfb8a77cf15745ae73bdd
author_run: session_01XTbxEZ8JBRnQVCkqjMys6i
stamped_at: 2026-12-08T22:06:54Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-08-team-price-warmup-and-copy/comprehension.md
report_sha256 comprehension: b4a80a76f4894904320655290871004bf9067ef57703c464ec79b6f4f265d586
review adversarial: docs/designs/reviews/2026-12-08-team-price-warmup-and-copy/adversarial.md
report_sha256 adversarial: 840abbe2b82bc492e4038ef44401b2b3b15a6173a62f6e82d0c21d2dfe5ef97d
review readiness: docs/designs/reviews/2026-12-08-team-price-warmup-and-copy/readiness.md
report_sha256 readiness: 210027075f55fe1f42ca4e9eef54cec24612f1de111a57ee197590412924332b
-->
