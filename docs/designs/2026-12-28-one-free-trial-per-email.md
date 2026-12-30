# One free trial per plan for each email address

## Problem

Checkout starts a 14-day trial with no card for Pro (PR #7010) and for Team (PR #6777). Nothing limits how many trials one email address can start. Run against the real server with a fake Stripe, these five trial checkouts produced five live keys:

1. `buyer@acme-corp.io`
2. `Buyer+again@Acme-Corp.io` (same mailbox as order 1)
3. `someone.else@acme-corp.io` (a different person)
4. `j.doe@gmail.com`
5. `jdoe+x@googlemail.com` (same mailbox as order 4)

Stripe does not limit this for us. Its "Limit customers to 1 subscription" setting is off, and even when on it ignores trialing and canceled subscriptions. Radar's free-trial control needs a saved payment method, which these trials do not have.

The buyer types the email on Stripe's page, so this server does not know it when it creates the checkout. The check can only run when the completed checkout is turned into a license key.

## Goals and non-goals

Goals: one free trial per plan (one Pro, one Team) for each email address, obvious variants of an address counting as the same; a refused buyer is told on the success page that the trial was used and how to subscribe; no paying or returning customer is ever blocked from buying or loses access.

Non-goals: stopping a person who uses a second address (there is no email verification); recording trials that started before this ships; changing Stripe settings, prices or secrets.

## Terms

- **Session**: a completed Stripe Checkout session. Its id (`cs_...`) is the **order id**. The webhook and the success page both receive the same session, so both pass the same order id.
- **Key store**: the server's JSON file of license keys. Every write happens inside `withKeyStoreLock`.
- **`provisionApiKey`**: the function that issues a key. It returns early when an order id was already fulfilled.
- **Google sign-in entitlement**: a signed-in user with a `trialing` or `active` Stripe subscription for that address is given a key. It does not issue one for a subscription id listed in the key store's `canceledSubscriptions`.

## Plan

1. **Mark trial checkouts.** `buildCheckoutSessionPayload` already computes `shouldStartTrial`. It is true when the session starts a trial. Today `trial: '0'` turns the Pro and Team trials off but an explicit trial length would still start one, so this change makes `trial: '0'` win over everything. The payload gets `metadata.freeTrial = 'true'` when a trial starts, written after the caller's metadata, so a caller cannot set or clear it. Only marked sessions are ever limited. No checkout created before this change can be refused.
2. **Canonical address.** Lowercase and trim, and drop everything from the first `+` in the local part (the existing `canonicalizeEmailAddress`). For `gmail.com` and `googlemail.com`, also drop dots and use `gmail.com`. If that leaves nothing, use the trimmed lowercase address.
3. **Remember a hash.** The key store gets `freeTrials: { '<plan>:<sha256 of canonical address>': { orderId, at } }`, where `<plan>` is `pro` or `team`. No address is added anywhere. The hash is not anonymization: the same store already holds the plain address next to each key.
4. **Decide inside the key store lock.** `provisionApiKey` gets `freeTrial: '<pro|team>'` for a marked session, the plan taken from the session's `planId` (`team`, otherwise `pro`). The check runs after the fulfilled-order early return, so an order that already has a key is never judged again. With an address whose hash is recorded for that plan under a **different** order id, it returns `reason: 'trial_already_used'` and writes nothing. When the recorded order id is this order, it carries on. When nothing is recorded, it records the hash in the same save as the key. There is no other evidence of a used trial: old or disabled keys are not consulted.
5. **Refuse only when Stripe confirms the trial is canceled.** A new async helper, `provisionCheckoutKey`, wraps the call. On `trial_already_used`:
   - If `canceledSubscriptions` already lists the session's subscription id, the refusal stands.
   - Otherwise it reads the subscription. `canceled`: the refusal stands. `trialing` with no `default_payment_method`: it cancels. If the cancel errors or times out, it reads the subscription again, and the refusal stands only if it is now `canceled`. This covers the webhook and the success page canceling at the same moment.
   - When the refusal stands it writes `canceledSubscriptions[subscriptionId]` and disables any key carrying exactly that non-empty subscription id (Google sign-in may have issued one first). The entry has the existing shape `{ customerId, eventCreatedAt, disabledAt }`. It does not call `disableCustomerKeys`, which would also record a customer revocation. Stripe's `customer.subscription.deleted` event for our cancel still records one for that Stripe customer; that customer is new for each checkout (none is passed to Stripe), so it blocks nobody's later purchase.
   - In every other case (another status, a card already added, a permission or network error) it logs a warning and calls `provisionApiKey` again without `freeTrial`, which issues the key as today and records nothing. If that call answers `subscription_cancelled` (the other caller canceled meanwhile), it is treated as a refusal.

   So no state exists in which a subscription can still bill while its key is withheld.
6. **Tell the buyer.** A refused webhook answers `{ handled: true, action: 'trial_already_used' }`, sends no email and writes no `paid` funnel or revenue row. `GET /v1/billing/session` returns `keyWithheldReason: 'trial_already_used'` and `payNowPath`. The success page says the address already used its Pro (or Team) free trial and nothing was charged, and its button reads "Subscribe to Pro" (or Team), linking to `payNowPath`, charged today. The headline becomes "No new trial was started." and the line above the button reads "To subscribe, pay today." Once the lookup answers, the page's "ready" text and activation cards are hidden. A missing or unexpected `payNowPath` links to `/pricing`.
7. **Pay-now path.** `payNowPath` is `/checkout/pro?trial=0&plan_id=<pro|team>&billing_cycle=<cycle>&seat_count=<n>`, built from the session's metadata. It never contains the address. The buyer goes through the normal checkout page and its human-click check. `trial=0` is carried into the checkout metadata, where step 1 turns the trial off. A session without the free-trial mark is never judged, so this path always issues a key, whatever the address did before: a returning paying customer can always buy. Only the value `0` is honored, so the parameter can remove a trial and can never add or lengthen one. The page then shows pay-now wording.
8. **Pay-now email.** A Pro buyer who was charged at checkout is currently told "You have 7 days of Pro access", and the fallback email builder tells a charged Team buyer they are on a trial. With this change both builders say the plan is live for a charged Pro or Team buyer, with the billing portal link.
9. **Say so before checkout.** Stripe's submit text for Pro and Team trials adds "One free trial per plan for each email address."
10. **Off switch.** `THUMBGATE_TRIAL_LIMIT=0` skips the check.

## Alternatives

- **Stripe's one-subscription limit or Radar.** Neither covers card-less trials, and both are Stripe settings.
- **Ask for the email before creating the checkout.** Anonymous checkout is deliberate, and the buyer can still type another address on Stripe's page.
- **Require a card again.** Reverses the no-card decision.
- **One trial per address across both plans.** Stricter, at most one trial per address. Not chosen: someone who tried Pro and now wants Team is the buyer we want (coordinator, 2026-12-28), and the cost is at most two trials per address.
- **Count old disabled keys as used trials.** Also catches former paying customers and rotated keys, and makes a replayed order depend on unrelated keys. Trials are few today, so the gain is small.
- **Look up past subscriptions in Stripe by email.** The list filter is exact and case-sensitive, so variants are missed.
- **Refuse first and retry the cancel.** Leaves a live trial with no key, which a buyer could add a card to and be charged.

## Failure modes

| Failure | Result |
|---|---|
| Stripe cannot retrieve or cancel | Key is issued; warning logged. One extra trial. |
| Two different orders for one address and plan arrive together | The lock records the first; the second is refused. |
| Webhook and success page judge one refused order together | Both may cancel; the loser reads `canceled` and refuses too. |
| Same order replayed or page reloaded | Fulfilled-order return or matching order id: same answer as before. |
| Refused order replayed | Refused again; Stripe already says `canceled`. With the off switch on, or the hash deleted, the replay reads as a canceled subscription: no key is issued, and nothing was charged. |
| Wrong refusal | Set the off switch, or delete `<plan>:<hash>` from `freeTrials` (`trialEmailHash(address)` computes the hash); the buyer checks out again. |

## Files

- `scripts/billing.js`: marker, submit text, canonical address, check in `provisionApiKey`, `provisionCheckoutKey`, webhook and `getCheckoutSessionStatus`, pay-now email wording.
- `scripts/mailer/resend-mailer.js`: pay-now email wording.
- `src/api/server.js`: success-page message, `trial=0` pass-through, pay-now page wording.
- `tests/free-trial-limit.test.js`: new.
- `tests/billing.test.js`: the assertion that expects the subject `Your 7-day ThumbGate Pro trial is live` for a charged Pro buyer.
- `tests/mailer.test.js`: the two assertions that expect `7 days of Pro access` for a charged Pro buyer, and those tests' names.
- `package.json`: add the new test to the `test:billing` script.
- `.changeset/one-free-trial-per-email.md`: new.

## Detailed Implementation Plan

Phases, each ending in a checkpoint: (A) items 1 to 3 with the existing billing and mailer tests passing on their updated wording; (B) item 4, the new tests passing; (C) item 5, the end-to-end before and after.

1. `scripts/billing.js`
   - `buildCheckoutSessionPayload`: `shouldStartTrial` is false whenever `trial` is `'0'`, `'false'` or `'no'`.
   - `trialEmailHash(email)`: canonical address as in step 2, SHA-256 hex, `''` for no address. Exported, so support can compute a hash.
   - `buildCheckoutSessionPayload`: `freeTrial: (!pack && shouldStartTrial) ? 'true' : null` in metadata; add the sentence to the two trial submit messages.
   - `provisionApiKey`: apply step 4 right after the fulfilled-order return, only when `opts.freeTrial` (the plan, `pro` or `team`), the switch is on and the hash is non-empty; the record key is `<plan>:<hash>`. `store.freeTrials = store.freeTrials || {}`. All later return paths that issue or reuse a key save the store already; the record is set before them.
   - `provisionCheckoutKey(customerId, session, opts)`: step 5, using `withTimeout(..., 5000)` around `subscriptions.retrieve` and `subscriptions.cancel`. Use it for the webhook call and the status-lookup call.
   - Webhook: return right after a refusal, before any funnel or ledger write.
   - `getCheckoutSessionStatus`: skip the trial email, add `keyWithheldReason` and `payNowPath`.
   - `buildTrialActivationEmail`, when `trialing === false` and the plan is `pro` or `team`: subject `Your ThumbGate Pro plan is live` (or `Team`), headline the same with a period, preheader `Activate your key. Manage your subscription from the billing portal.`, the two `trial key` phrases become `key`, and the body names the portal link.
2. `scripts/mailer/resend-mailer.js`, `renderTrialWelcomeBodies`: a charged Pro buyer gets headline `Your ThumbGate Pro plan is live.`, subhead `Manage or cancel your subscription at <portal> (enter your key).` and no trial wording, as charged Team buyers already do.
3. `src/api/server.js`
   - `buildCheckoutBootstrapBody`: `trial: params.get('trial') === '0' ? '0' : undefined`. `buildCheckoutAttributionMetadata`: copy `trial` only when it is `'0'`.
   - Add `trial` to `TRACKED_LINK_QUERY_KEYS` and the key list in `renderProCycleSwitch`. `resolveCheckoutIntentPlanView` puts `trial: '0'` in `directFields`, so the form posts it even when hidden attribution inputs are not rendered.
   - `resolveCheckoutIntentPlanView` returns `noTrial` and treats it like the trial-off environment switches; `renderProTrialTerms` and `renderCheckoutIntentPage` read `planView.noTrial`.
   - Success page script: the refusal message and the link (copy as in Plan step 6).
4. Tests (`tests/free-trial-limit.test.js`), against the real functions with a fake Stripe:
   - plus tags, capitals, Gmail dots and `googlemail.com` are refused; a different address is not;
   - the same order replayed keeps its key; an unmarked session is never refused;
   - posting the pay-now page's own form to `/go/pro-direct` (Pro and Team) and `/go/pro-annual` creates a checkout with no trial and no marker;
   - a key that Google sign-in issued for the refused subscription is turned off;
   - a failed cancel, a card already added or a non-trialing subscription still gets a key;
   - two callers judging one refused order both end refused;
   - a Pro trial does not block a Team trial, and a second Team trial is refused;
   - a former paying customer and a refused buyer can both buy through the pay-now path;
   - a refusal writes no paid rows and returns `payNowPath`; the other customer's key stays active;
   - `/checkout/pro?trial=0` shows pay-now wording, and its session has no trial and no marker;
   - a pay-now Pro email does not mention a trial;
   - `trial: '0'` with an explicit trial length starts no trial;
   - `THUMBGATE_TRIAL_LIMIT=0` refuses nothing;
   - a refused Team buyer's `payNowPath` keeps `seat_count`;
   - the fake Stripe throws on canceling an already canceled subscription, so the two-caller case exercises the re-read.
5. Run the server end to end before and after: a local script starts the real server with a stand-in `stripe` module and posts unsigned test webhooks for orders 1 to 5 from Problem, order 6 (a paid $19 order from another address) and order 7 (a paid $19 pay-now order from the address refused in order 2). Expected after: keys for orders 1, 3, 4, 6 and 7; orders 2 and 5 canceled; `/v1/billing/summary` counts two paid orders.

## Limits

- A refused buyer is told only on the success page; no email is sent. Someone who closes the tab before it loads gets no message and no key, and nothing is charged.
- One address can have one Pro and one Team trial. A second email address gets another of each. The key shows on the success page even for a made-up address. This raises the effort, nothing more.
- A person can use up another person's trial by typing their address.
- Trials started before this ships are not recorded, so each such address can start one more.
- Stripe Payment Links never carry the marker.
- Pages that link back to checkout without `trial=0` (the cancel page, the Team cross-sell) may offer a refused buyer a trial again; it is refused again with the same pay-now link.
- The local tool that merges feedback roots keeps one store's `freeTrials`.

<!-- design-review
verdict: GO
doc_sha256: 5a1f86dd1ffbefe5cc78c3fa15821958035f7d463aa11c287855e71eff28b111
author_run: session_01XTbxEWn8SUjMULHDANMApW
stamped_at: 2026-12-28T23:34:57Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-28-one-free-trial-per-email/comprehension.md
report_sha256 comprehension: 1c0c33448312a6a180798db15b7ee642410ba6df4f01bb57d229c5c6328e921e
review adversarial: docs/designs/reviews/2026-12-28-one-free-trial-per-email/adversarial.md
report_sha256 adversarial: f664d62ca582876aef3007a492a05531e792ca579bdf51f92a9c6e7c80efce0c
review readiness: docs/designs/reviews/2026-12-28-one-free-trial-per-email/readiness.md
report_sha256 readiness: 617d14515aedc3963a32dd9ef2f2aa76a8642d5fd49c1918d1ca858e08330b92
-->
