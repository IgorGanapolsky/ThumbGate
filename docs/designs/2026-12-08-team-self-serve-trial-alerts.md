# Team self-serve checkout, 14-day trial, hosted alerts and a hash-chained audit log

Status: the code was written first and this design is reviewed against it (the order is wrong for the design-review policy; the review is real but is not a pre-implementation gate). The coordinator's note of 2026-12-08 (team thread) records the owner's decisions on price, card-required trial, alerts and hash chain. Author: the team-sync thread. Date: 2026-12-08.

## Terms

- **Break-glass override**: `thumbgate unblock <gate>` lets a person lift one gate for a short time with a stated reason. For a shared team rule the override is reported to the team audit log.
- **Secret gate**: the built-in ThumbGate check (`secret-exfiltration`) that denies a tool call that would print or send a credential.
- **Pilot**: the older request-only 14-day team trial run by hand. **Enterprise** is only the name of that contact-us path; there is no Enterprise product tier in code.
- **Bootstrap workflow**: `.github/workflows/stripe-bootstrap-catalog.yml`, which runs `scripts/stripe-bootstrap-saas-catalog.js` to create Stripe products and prices. Its dry run on 2026-12-08 failed with "STRIPE_SECRET_KEY does not look like a Stripe secret key": the repo secret holds a value that is not a Stripe key. The production server uses its own key from its environment, which works.
- **Price validation**: `resolveActiveStripePriceId` retrieves the configured price and requires it to be active, USD, the page amount, monthly and one interval. The configured Team id is the old $49 price, so it fails the amount check.

## Goals and non-goals

Goals: a team lead can start a Team trial and pay without talking to us; owners learn about overrides and secret blocks in Slack; an edited history is detectable. Non-goals: annual Team billing (the 288 constant is unused and Team stays monthly), SAML, changing the free local CLI, trial-abuse fraud tooling, a hosted append-only ledger.

Success metrics (no baseline: there are no Team customers today): the first month's Team checkout starts and paid conversions from the funnel events; a kill criterion for the card-required trial is given under Risks. Alert delivery is best effort and is not measured.

## Problem

Team rule sync shipped in 1.92.0 (`scripts/team-rules.js`), but a team can only be created by an owner whose billing record says Team or whose account an operator granted a pilot. `thumbgate.ai/pricing` still says "request a pilot, there is no team checkout", so nobody can pay for what we built. Three gaps follow:

1. No self-serve purchase. Engineering managers have to email us. Price is also wrong for the market (the dormant constants say $49 per seat with a three-seat minimum).
2. No hosted signal. The point of a paid team plan is that a lead learns when a teammate overrides a shared rule ("break-glass") or when ThumbGate blocks a secret leak. Today those only land in an audit list the owner must open.
3. The audit list is a JSON array in a file. An operator or a leaked store file could edit or delete an entry and nobody could tell. A team owner buying an audit trail needs edits to be detectable.

Constraint: the local CLI stays MIT, local and not rate-limited (another thread owns that). Only hosted features are paid. We never take a card number ourselves; Stripe Checkout collects it.

## Plan

Four changes, one PR, because they ship as one customer-facing offer.

1. **Price and seats.** Team becomes $24 per seat per month, two seats minimum (`scripts/commercial-offer.js`: `TEAM_MONTHLY_PRICE_DOLLARS` 24, `TEAM_ANNUAL_PRICE_DOLLARS` 288, `TEAM_MIN_SEATS` 2). The buyer picks a seat count on `/pricing`, which links to the existing `/checkout/pro?plan_id=team&seat_count=N` path. The pricing page, product facts and generated surfaces say so; the request-only pilot stays as an Enterprise option.
2. **Card-required 14-day trial.** In `scripts/billing.js`, `buildCheckoutSessionPayload` sets `subscription_data.trial_period_days = 14` for the Team plan (explicit `trial=0` opts out). `payment_method_collection` is already `always`, so Stripe takes the card at checkout and charges on day 14; the buyer can cancel before then in the Stripe portal. The page says "cancel anytime before day 14".
3. **One persistent Stripe price, found or created by lookup key.** Checkout refuses inline `price_data` (it created ad hoc prices). The configured Team price id in code is the old $49 price, so Team checkout would fail. `ensureTeamSeatPrice(stripe)` in `scripts/billing.js` looks up the active price with lookup key `thumbgate_team_seat_24_monthly` ($24, monthly); if missing it finds or creates the `ThumbGate Team` product and creates that one price, then caches the id for the process. It runs only when the configured Team price fails validation (`STRIPE_PRICE_MISCONFIGURED`). Because the price id in code is still the $49 price, every Team checkout takes this path until `STRIPE_PRICE_ID_TEAM_MONTHLY` is set to the new id; the process caches the id and a warning is logged when the price is created. The Checkout Session metadata records the price actually charged. The price is created with `transfer_lookup_key`, products are searched across up to five pages, and a create error that is not about the lookup key is rethrown instead of being treated as a lost race. Pro keeps its strict refusal. The fallback runs only for a definite mismatch (not for a transient Stripe lookup failure), validates amount, currency, interval and active on both the found and the lost-race price, logs a warning, and throws `STRIPE_PRICE_MISCONFIGURED` otherwise. The buyer's seat count becomes the Stripe line-item `quantity`; the two-seat minimum and a 100-seat cap are enforced server-side in `normalizeSeatCount`. `scripts/stripe-bootstrap-saas-catalog.js` gets the same lookup key and amount so the manual bootstrap workflow produces the identical price. The repo's `STRIPE_SECRET_KEY` secret is not a valid Stripe key (the dry run said so), so the server's own live key is the only route; nobody enters a card to create a price.
4. **Hash-chained audit log and alerts** (`scripts/team-rules.js`).
   - Every audit entry gets `seq`, `prev` and `hash = sha256(prev + canonical(entry))`. `verifyChain` recomputes; editing, deleting or reordering an entry breaks the chain at that entry. When the 5000-entry cap drops old entries the last dropped hash becomes `auditAnchor`. Teams created from this version carry `chained: true`; for them any entry without a hash fails verification. For older teams, unhashed entries are accepted only as a contiguous prefix (counted as `legacy`); an unhashed entry after a hashed one fails. Stripping the hash fields from some entries therefore cannot hide an edit, and `seq` must be contiguous, so a deleted or reordered middle entry fails. The first hashed entry's `prev` is `auditAnchor` (set when the cap drops entries) or the literal `genesis`. A broken chain is reported as `ok:false` with the broken `seq` and the last good head. `readAudit` returns `chain` with `head`; `thumbgate team audit --verify` and the `/team` page show it. The owner can copy `head` (printed by `thumbgate team audit --verify` and shown on `/team`) and compare it later; `thumbgate team audit --expect-head=<hash>` reports whether a saved head is still in the history (or is the anchor), so a shortened or rewritten log is caught while the saved head is within the 5000-entry window. **What this guarantees, and what it does not.** It detects edits, deletions and reordering of individual entries, and a shortened log if the owner kept a head. It does not stop whoever controls the server store from deleting the `chained` flag and every hash (the log then looks like an old team's legacy log) or from rebuilding a complete new chain: against that attacker only a head saved outside our servers helps. Every alert to the webhook carries the entry's hash, which gives owners an automatic off-server copy of heads. The product copy therefore says "hash-chained so an edited history is detected", not tamper-proof.
   - Alerts: the owner sets a Slack incoming webhook (host must be `hooks.slack.com`) and/or a generic https webhook (public DNS name only: no IP literals, `localhost`, `.internal`, `.local`, userinfo or custom port) with `thumbgate team alerts --slack=URL --webhook=URL`, stored on the team and never returned. Two events send: `rule_overridden` (existing) and new `secret_leak_blocked`. A message carries team name, actor label, machine and rule id or reason, never rule text. Changing the alert destinations also alerts the previous destinations. Message text from members is control-stripped, HTML-escaped (so Slack `<!channel>` and link markup are inert) and truncated. Sending is fire and forget with a 4 second timeout; failure never blocks the audited action and is not surfaced. Alerts fire only while the team's plan is active. At send time the host is resolved and every address is checked against a list of non-global ranges (`net.BlockList`: loopback, private, link-local, CGNAT, documentation, benchmark, multicast, NAT64, 6to4, unique-local, site-local, v4-mapped forms); the connection is pinned to the checked address, so wildcard DNS and rebinding to a private address are refused. Trailing-dot hosts are refused when the URL is set.
   - New client report path: when the secret gate denies a call, `scripts/gates-engine.js` `buildSecretGuardResult` calls `reportSecretBlockDetached()` (a detached `thumbgate team secret-block`) only if the machine is linked to a team. It sends no content, only that a block happened. `secret_leak_blocked` reports are not audit-chain entries: they go to a separate ring of 200 signals per team, so a member cannot push override entries out of the chain, and alerts label them "unverified, reported by the member's machine". A machine is "linked" when `thumbgate team login` stored a team token in `~/.thumbgate`. The client spawns at most once a minute (stamp file; the child gets a trimmed environment without keys or tokens) and the server keeps at most one signal and alert per member per minute; the event is client-asserted, so it is evidence of a report, not proof. `THUMBGATE_TEAM_SYNC=0` disables it. This never changes the block decision.
   - New routes: `POST /v1/team/alerts` (owner, Team entitlement), `POST /v1/team/secret-block` (any member).

## Alternatives

- **Create the price with the bootstrap workflow only.** Rejected: the repo secret is not a usable key, so the price would stay missing and checkout would fail until someone fixes the secret. The lookup-key fallback is idempotent and also covers the workflow.
- **Inline `price_data` for Team.** Rejected: it is the exact behaviour the guard exists to stop (ad hoc prices and products piling up).
- **Trial without a card.** Rejected: card-required trials convert far better (25-35% against 4-6% in the benchmark the owner supplied) and the product has few buyers to waste; the card is entered in Stripe, not by us.
- **Full external append-only log (a hosted ledger) for the audit trail.** Rejected for now: the hash chain detects edits and the owner-held head catches a rewritten tail; an external anchor is a later step.
- **Alert through our own email or a ThumbGate Slack app.** Rejected: an owner-supplied webhook needs no OAuth app review and no new stored credentials beyond one URL.

## Files

Protected files this change edits, by exact path:

- `scripts/billing.js` (trial, `ensureTeamSeatPrice`, checkout fallback)
- `scripts/stripe-bootstrap-saas-catalog.js` (the $24 price and lookup key)
- `scripts/gates-engine.js` (one call in `buildSecretGuardResult` that reports a secret block to the team)

Other files: `scripts/commercial-offer.js`, `scripts/team-rules.js`, `src/api/server.js` (routes, `/team` page, checkout interstitial copy), `bin/cli.js` (unchanged dispatch to `teamCommand`), `config/product-facts.json` and the generated README, `public/pricing.html`, guides and `llms.txt`, `docs/COMMERCIAL_TRUTH.md`, tests (`tests/team-rules.test.js`, `tests/billing.test.js`, `tests/checkout-active-price-id.test.js`, `tests/stripe-bootstrap-saas-catalog.test.js`, pricing and claims tests), and `.changeset/team-self-serve-checkout.md`.

## Detailed Implementation Plan

1. `commercial-offer.js`: set the three constants. `product-facts.json`: `teamOffer` text and `notShipped` becomes SAML single sign-on; run `node scripts/product-facts.js --write`.
2. `billing.js`: add `TEAM_SEAT_LOOKUP_KEY`, `ensureTeamSeatPrice`; in the checkout creation function wrap `resolveActiveStripePriceId`: on `STRIPE_PRICE_MISCONFIGURED` for plan `team`, use `ensureTeamSeatPrice`. In `buildCheckoutSessionPayload` compute `teamTrial` and default trial days to 14 for Team.
3. `team-rules.js`: `canonicalEntry`, `chainHash`, `audit()` appends chain fields and trims with an anchor, `verifyChain`, `validateAlertUrl`, `sendAlerts`, `setAlerts`, `recordSecretBlock`, `reportSecretBlockDetached`, `team alerts`, `team secret-block`, `team audit --verify`; export `_setAlertSender` for tests.
4. `server.js`: two routes, chain and alert status on `/team` and in `teamStatus` for owners, interstitial copy.
5. `gates-engine.js`: the guarded call.
6. Tests: chain tamper (edit and delete), alert destinations (valid and each rejected shape), alert payload carries no rule text, webhook URLs are never read back, billing trial 14 days and lookup-key creation once, e2e and claims updates. Verify: `node --test` on the touched test files.

## Rollout and rollback

Ships in one release. The Stripe price is created on the first Team checkout. Rollback: revert the PR; existing subscriptions keep working in Stripe, and stores written by this version stay readable (extra fields are ignored by older code). If the fallback creates a wrong price, archive it in Stripe and set `STRIPE_PRICE_ID_TEAM_MONTHLY`.

## Risks and trade-offs

- Card-required trial: conversion of starters is higher but starts are fewer. This is the owner's decision (benchmark in the coordinator note: 25-35% with a card against 4-6% without), measured by the metrics above and reversible with `trial=0`. Stripe's page shows the trial text; a failed charge on day 14 cancels the subscription (`missing_payment_method: cancel`); entitlement follows the existing billing record (`trialing` counts as active, a cancelled subscription ends it, and the team's stored rules stay on disk but stop syncing with a 402). The maximum is 100 seats, so the largest day-14 charge is $2,400; the Stripe page states the trial and the day-14 charge in its submit text. Whether Stripe emails a trial-ending reminder is a Stripe dashboard setting we do not control from code; turning it on is an operator follow-up. Cancelling before day 14 uses the existing billing-portal link in the buyer's receipt email. One person can start several trials with different cards; not addressed here; if trial starts exceed paid conversions by more than 10 to 1 in the first month, switch Team to `trial=0` and revisit.
- Alert flooding and log eviction are bounded by the per-member per-minute limit. The audit file is read and rewritten whole on every call (existing behaviour, cap 5000, single server instance); a second instance would race on the file, same as the rest of team sync.
- The chain's limits are stated under Plan item 4. Two instances during a deploy can race on the store file (same as the rest of team sync, a known limitation).
- An alert is sent before the store write completes, so a failed write can alert for an entry that was not saved; accepted because alerts are advisory.
- `reportSecretBlockDetached` runs in `buildSecretGuardResult`, so any caller of that function on a linked machine can report; it is rate limited and unverified by design.
- The Slack URL is stored in the same plain JSON file as the rest of the team store; it is a bearer secret for posting to one channel only.
- Price $24 and the two-seat minimum are the owner's decision for this offer (coordinator note 2026-12-08); the unused annual constant stays until annual billing is designed.
- Stripe writes from the checkout path happen at most once per process and only for a definite Team price mismatch.
