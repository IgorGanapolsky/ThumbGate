# One free trial per email address

## Problem

Since #7010 (Pro) and #6777 (Team), checkout starts a 14-day trial with no card. Nothing limits how many trials one email address can start. Tested against the real server with a fake Stripe: five trial checkouts, including `buyer@acme-corp.io` and `Buyer+again@Acme-Corp.io`, produced five live keys.

Stripe does not limit this for us. "Limit customers to 1 subscription" is off, and even when on it ignores trialing and canceled subscriptions. Radar's free-trial control needs a saved payment method, which these trials do not have.

The buyer types the email on Stripe's page, so the server does not know it when it creates the checkout. The check has to run when the completed checkout is turned into a key.

## Plan

1. **Mark trial checkouts.** `buildCheckoutSessionPayload` sets `metadata.freeTrial = 'true'` whenever it starts a trial, and `null` otherwise. It is written after the caller's metadata, so a caller cannot set or clear it. Only marked sessions are ever limited, so no checkout created before this change can be refused or canceled.
2. **Canonical address.** Trim and lowercase. Drop everything from the first `+` in the local part. For `gmail.com` and `googlemail.com`, also drop dots and use `gmail.com`. If nothing is left of the local part, keep it as typed.
3. **Remember a hash only.** The key store gets `freeTrials: { <sha256 of canonical address>: { orderId, subscriptionId, at } }`. No address is added anywhere.
4. **Decide inside the key store lock.** `provisionApiKey` receives `freeTrial: true` from the webhook and the success-page lookup. With an email, it refuses when the hash is recorded for a different order, or when a disabled subscription key from a different order and subscription has the same canonical address (trials that ended before this change). Otherwise it records the hash and issues the key as today. The same order asked twice (webhook replay, page reload) is never refused.
5. **What refusal does.** No key. Any key already made for that subscription is disabled. The subscription id is written to `canceledSubscriptions`, so Google sign-in cannot grant it. The trial subscription is canceled in Stripe, and only if Stripe says it is still `trialing`. If the cancel fails, the webhook answers 503 so Stripe retries. The webhook writes no `paid` funnel or revenue rows and sends no trial email.
6. **Tell the buyer and let them pay.** `GET /v1/billing/session` returns `keyWithheldReason: 'trial_already_used'`. The success page says the address already used its free trial and nothing was charged, and links to `/checkout/pro?trial=0&plan_id=...`, which has no trial.
7. **Pay-now pass-through.** `/checkout/pro` and `/go/pro-direct` carry `trial=0` through to the checkout metadata. Only the value `0` is carried, so the parameter can remove a trial and can never add or lengthen one. With it, the page shows price and pay-now wording instead of trial wording.

## Alternatives

- **Stripe's one-subscription limit or Radar.** Rejected: neither covers card-less trials, and it is a Stripe settings change.
- **Ask for the email before creating the checkout, then skip the trial for a known address.** Rejected: anonymous checkout is deliberate, and the buyer can still type a different address on Stripe's page.
- **Require a card again.** Rejected: it reverses the no-card decision.
- **One trial per plan instead of one per address.** It would let a Pro trial user try Team free. Not chosen because the request was one trial per address.
- **Look up past subscriptions in Stripe by email.** Rejected: the list filter is exact and case-sensitive, so variants are missed, and it adds a failure mode to the webhook.

## Files

- `scripts/billing.js`: marker, canonical address, check in `provisionApiKey`, refusal handling in the webhook and `getCheckoutSessionStatus`.
- `src/api/server.js`: success-page message, `trial=0` pass-through, pay-now wording.
- `tests/free-trial-limit.test.js`: new.
- `package.json`: add the test to the test chain.
- `.changeset/one-free-trial-per-email.md`: new.

## Detailed Implementation Plan

1. `scripts/billing.js`
   - Add `canonicalTrialEmail(email)` and `trialEmailHash(email)` (empty string when there is no address).
   - In `buildCheckoutSessionPayload` metadata: `freeTrial: (!pack && shouldStartTrial) ? 'true' : null`.
   - In `provisionApiKey`, after `loadKeyStore` and before the cancellation checks: if `opts.freeTrial` and the hash is not empty, apply step 4. On refusal disable keys whose `subscriptionId` matches, set `canceledSubscriptions[subscriptionId]`, save, and return `{ key: null, customerId, entitlementActive: false, reason: 'trial_already_used' }`. On success, write `freeTrials[hash]` in the same `saveKeyStore` as the key (including the reuse paths).
   - Pass `freeTrial: session.metadata?.freeTrial === 'true'` and `customerEmail` from both callers.
   - Add `async cancelRefusedTrial(subscriptionId)`: retrieve; if `status === 'trialing'`, cancel; return `false` only when retrieve or cancel throws.
   - Webhook: when the result reason is `trial_already_used`, call it and return `{ handled: false, retryable: true, reason: 'trial_cancel_failed' }` on `false`, else `{ handled: true, action: 'trial_already_used' }`, before any ledger write.
   - `getCheckoutSessionStatus`: on refusal call it (result ignored; the webhook retries), skip the trial email, add `keyWithheldReason`, keep `noCharge: true`.
2. `src/api/server.js`
   - `buildCheckoutBootstrapBody`: `trial: params.get('trial') === '0' ? '0' : undefined`. `buildCheckoutAttributionMetadata`: copy `trial` only when it equals `'0'`.
   - Add `trial` to `TRACKED_LINK_QUERY_KEYS` and `CHECKOUT_HIDDEN_ATTRIBUTION_KEYS`.
   - `renderCheckoutPlanView`, `renderProTrialTerms`, `renderCheckoutIntentPage`: treat `trial=0` like the existing trial-off environment switches.
   - Success page script: when `keyWithheldReason === 'trial_already_used'`, show the message and the pay-now link. The link carries plan and billing cycle only, never the address.
3. Tests (`tests/free-trial-limit.test.js`), each run against the real functions with a fake Stripe:
   - variants of one address are refused; a different address is not; Gmail dots and `googlemail.com`;
   - the same order replayed keeps its key; an unmarked (pre-change) session is never refused;
   - refusal cancels only a `trialing` subscription, answers retryable when the cancel throws, and writes no paid rows;
   - an ended trial's disabled key blocks a new one; an active key from before the change does not;
   - `/checkout/pro?trial=0` shows pay-now wording and the created session has no trial.
4. Run the server end to end before and after with the same five checkouts plus one paid control order.

## Limits

- A second email address still gets a second trial. There is no email verification, and the key shows on the success page even for a made-up address. This raises the effort, nothing more.
- Trials still running on the day this ships are not recorded, so those addresses can start one more.
- One trial per address covers Pro and Team together.
