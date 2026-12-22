# Signed Pro keys, server slice: issue marker keys and answer `POST /v1/license/refresh`

## Overview

The client half of signed Pro keys is merged (PRs 6799 and 6804, design `docs/designs/2026-12-22-signed-pro-keys-phase1.md`, reviewed GO). A key shaped `tg_s_` plus 32 lowercase hex characters is a marker key: the client treats it as Pro only while a signed, expiring token for it sits in `~/.thumbgate/license.json`. Nothing on the server mints marker keys or signs tokens yet, so the client half is inert. This slice adds the server half. Until the owner sets two Railway variables, no marker key is minted, the refresh route answers 503, and no buyer sees any change; the route and counters exist on merge but do nothing. Terms (marker key, counted token, enforcement, phase 2 = the later step that makes every key need a token, Entire = the code-review tool whose finding on PR 6779 started this work) are defined in the phase 1 doc.

## Problem

A buyer who starts a card trial or a subscription, cancels, and keeps using Pro is possible today because a `tg_` key is Pro by its shape alone, forever (the open Entire finding on PR 6779). The client can now demand a token that expires after 7 days. Without a server that issues such tokens while the key is active in the key store (a Stripe `customer.subscription.deleted` webhook disables it), there is nothing to demand, and no way for a cancelled subscription to lose local Pro. "Active" here means the key store's flag, not a live Stripe status check; see Risks.

## Plan

### Issuing marker keys (`scripts/billing.js`)

- `provisionApiKey`: in the new-key branch only (the branch that today ends in `` `tg_${crypto.randomBytes(16).toString('hex')}` ``), the prefix is `tg_s_` when `opts.entitlementKind === 'subscription'` and `isSigningConfigured()` is true; otherwise `tg_`. The reuse branches (an existing active key for the customer, an already-fulfilled `orderId`) are not touched: a customer with an active key keeps it, whatever its prefix. Credit packs, GitHub Marketplace and other sources never pass `entitlementKind: 'subscription'`, so they stay `tg_`.
- `rotateApiKey`: the new key keeps the marker prefix if and only if the old key is a marker key; a `tg_pro_`, `tg_` or other key rotates to `tg_` as today.
- Hosted authentication is unchanged: `validateApiKey` and bearer extraction look keys up by exact string, and no code requires the `tg_` prefix except the `tg_op_`, `tg_creator_`, `tg_ent_` and `tg_pro_` special cases, none of which match `tg_s_`.
- `loadKeyStoreChecked()` returns `{store, healthy}`. `healthy` is false when the file `resolveKeyStoreReadPath()` names does not exist, cannot be read, or does not parse to an object whose `keys` field is a non-null plain object (`keys: null` and arrays are unhealthy). An unhealthy store must never be answered with 404 (that would end Pro for every marker-key holder a week later after a volume problem), so the route turns it into 503. The parsed result is cached keyed by the file's mtime, size and inode, and callers treat it as read-only. The key store is rewritten on usage updates, so under load the cache saves less than "once per change" suggests: the real bound is one parse per write plus per request that arrives after a write, on a store of at most a few thousand small records (0 paying customers today). The route is the only reader that matters for cost because the limiter (below) runs first.
- `getRefreshDecision(record, hasOtherActiveKey)` returns `{status, error, tier}` and is the only place the rules live (rows 5 to 9 of the table below; row 5 only matches when `customerId` is a non-empty string). The record's tier is its lowercased `tier` field if present, else its lowercased `plan`, else `pro`; when both are present and differ, `tier` wins. Known tiers are exactly `free`, `pro`, `team`, `enterprise`; any other value (for example `Gold`) is not paid and gets row 7. The `tier` in a 200 body and in the token is this derived tier.
- `module.exports` gains `loadKeyStoreChecked` and `getRefreshDecision`.

### Signing (`scripts/license-issuer.js`, new)

`issueProToken({tier, customerId}, {env, now, trustedKeys})` signs a 7-day Ed25519 token with `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` (a value containing `-----BEGIN` is a PEM, with literal `\n` sequences turned into newlines; anything else is base64 of a PEM) and `THUMBGATE_ENTITLEMENT_KID` using the existing `issueLicense` from `scripts/entitlement.js`, then verifies its own output against the shipped public keys (`verifyLicense`) and requires a verified `exp` and a tier that is not `free`. It returns `{token, exp}` or `null` and never logs or returns key material. `isSigningConfigured(env, {trustedKeys})` is true only when a probe token signs and verifies (cached 60 seconds), so a key whose kid is not shipped to clients counts as not configured. `THUMBGATE_LICENSE_TTL_SECONDS` (60 to 691200) is honored only when `NODE_ENV=test`; any other value, non-numeric input, or the variable outside `NODE_ENV=test` gives 604800. The probe calls `issueLicense` directly with tier `pro`, `customerId` `probe` and a 60 second life, and its cache is one global slot keyed by kid, key length and keyset identity. Test seam for the trusted public keys: `license-issuer.js` exports `setTrustedKeysForTests(keys)` (a module-level override that does nothing unless `NODE_ENV=test`) which `isSigningConfigured` and `issueProToken` use when no `trustedKeys` argument is passed, so `provisionApiKey` and the route, which call them with no arguments, can be tested with a throwaway pair; `resetProbeCache()` clears the probe and the override.

### The route (`src/api/server.js`)

`POST /v1/license/refresh` (kill switch: the variable `THUMBGATE_LICENSE_REFRESH` trimmed and lowercased equals `off`), `Authorization: Bearer <key>` read with the existing `extractBearerToken(req)` (not `extractApiKey`, which also accepts other headers), body ignored, `Cache-Control: no-store`, handled in the route chain right before the `GET /v1/metrics/real` branch, which is itself ahead of the global API-key check (`if (!isOperatorReadonlyGet(...) && !isCaptureOnlyPost(...) && !isAuthorized(req, expectedApiKey))`, the 401 that precedes every protected route); that position is after the CORS preflight and body guards, which a body-less POST passes unchanged, because the route authenticates by the marker key itself. It does not use the browser CORS or rate-limit-header helpers. The `Authorization` header is never logged. No file I/O happens before the limiter and the shape check (rows 1 and 2); the store stat and read happen in row 3 onward. Evaluation order:

| Order | Condition | Status and body |
| --- | --- | --- |
| 1 | per-IP limiter exceeded (the 121st request in a one-minute window is the first rejected) | 429, `Retry-After: 60` |
| 2 | bearer missing, longer than 128 characters, or not `^tg_s_[0-9a-f]{32}$` | 403 `{error:'not_a_marker_key'}` (same for legacy and garbage) |
| 3 | `THUMBGATE_LICENSE_REFRESH=off`, signing not configured, or store unhealthy | 503 `{error:'license_unavailable'}` (one body; the server log line names the cause, never the key) |
| 4 | key not in the store | 404 `{error:'unknown_key'}` |
| 5 | record `active:false` and the same `customerId` has another active key | 409 `{error:'key_rotated'}` |
| 6 | record `active:false` | 401 `{error:'license_inactive'}` |
| 7 | tier is `free` or not one of `pro`, `team`, `enterprise` | 403 `{error:'not_paid'}` |
| 8 | `remainingCredits` is a number and `<= 0` (null or undefined means unlimited, as in `validateApiKey`) | 402 `{error:'credits_exhausted'}` |
| 9 | otherwise | 200 `{token, exp, tier}`; if `issueProToken` returns `null`, 503 `license_unavailable` |

Limiter: a `Map` from the client address to `{count, windowStart}` in one-minute fixed windows, capped at 10,000 entries with the oldest inserted entry evicted; a window that rolls over resets its entry in place (it keeps its insertion position); it resets on deploy. The address comes from a new helper `getTrustedClientIp(req, env)` that returns the raw address string and nothing else: the trusted `X-Real-IP` when `RAILWAY_ENVIRONMENT_ID` or `RAILWAY_PROJECT_ID` is set and the header matches the existing `/^[0-9a-f:.]{3,64}$/i` check, otherwise `req.socket.remoteAddress`, otherwise `'unknown'`. `buildIntakeAlertRateLimitKey` becomes `sha256(getTrustedClientIp(req, env))`, which is byte-for-byte what it computes today, so the existing hashing tests in `tests/api-server.test.js` are untouched. The refresh limiter applies its own `limiterBucket(address)` to that raw string: an address containing `:` is parsed as IPv6 (`::` expanded to eight 16-bit groups, an IPv4-mapped `::ffff:a.b.c.d` treated as the IPv4 address) and the bucket is the first four groups joined by `:`; an address that does not parse (for example `:::::` or `...`) or is `unknown` is its own raw string as the bucket, so malformed values cannot spread across buckets. `server.js` exports both helpers next to `buildIntakeAlertRateLimitKey`, extracted from `buildIntakeAlertRateLimitKey` (which keeps hashing its result): `X-Real-IP` when `RAILWAY_ENVIRONMENT_ID` or `RAILWAY_PROJECT_ID` is set and the header looks like an address, otherwise the socket peer. The limiter is per process, so with several replicas the limit multiplies; Railway runs one replica today. There is deliberately no global counter: it would let an attacker with well-shaped random keys starve real renewals.

Counters: a top-level `licenseRefresh` object `{ok, unauthorized, unknown, rotated, unavailable, limited, other, legacySubscriptionKeys}` added to the existing unauthenticated aggregate `GET /v1/metrics/real` payload. Each response increments exactly one counter: 200 `ok`; 429 `limited`; 401 `license_inactive` and 403 `not_a_marker_key` `unauthorized`; 404 `unknown`; 409 `rotated`; every 503 (including a signing self-check that returns null) `unavailable`; 403 `not_paid` and 402 `other`. The first seven are in-memory integers that reset on deploy and carry no key, email or customer id. `legacySubscriptionKeys` is the number of active keys with `entitlementKind` `subscription` that do not match the marker shape, counted from the cached store and memoized for 60 seconds so the unauthenticated endpoint cannot be used to force repeated scans. It counts every such key regardless of age, so it is also the owner's list of customers who still keep shape-based Pro (see Risks); a rise after signing is switched on means a subscription key was minted unmarked (an existing credit-pack key reused, or signing unset at that moment). When the store is unhealthy the field is `null`, not 0. The count is public like the other aggregates and reveals only how many such keys exist.

Sequencing: the 14-day trial of PR 6779 and the existing card-less Team `trial_period_days` checkout must not be enabled in production before signing is configured and clients have adopted this release; otherwise trial keys are plain `tg_` keys that keep Pro after cancel. That is communicated to the owners of those paths; no code here enables or blocks them. The follow-up that ships a new public key must merge before signing is switched on (the shipped key `tgk_fd49d8ab2055` has unknown private-key custody).

### What the client does with each answer (merged client, phase 1 doc)

200 stores the token after verifying it locally. 401 deletes the stored token (Pro ends at once). Every other status (403, 402, 404, 409, 429, 503, network errors) changes nothing: the old token keeps working until its `exp`, at most 7 days, and the client retries at each session start, at most every 6 hours, from 4 days before expiry. So a server-side mistake such as a lost key store costs buyers nothing for about 3 days of retries, and the `unknown`, `unavailable` and `other` counters are the alert.

### Switching on (owner steps, not part of the code)

1. A follow-up PR ships a new public key in `config/entitlement-public-keys.json` (an owner-generated pair; the private half of the currently shipped key `tgk_fd49d8ab2055` has unknown custody, so it is left in place but never used for signing) and waits for client adoption (at least 14 days, judged from npm download counts and the `installVersions` field of `GET /v1/metrics/real`). Setting the variables earlier is safe by construction: `isSigningConfigured` verifies a probe token against the shipped keys, so a kid clients do not trust counts as not configured and the server keeps minting `tg_` keys and answering 503.
2. The owner sets `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` and `THUMBGATE_ENTITLEMENT_KID` in Railway. From then on new subscription keys are `tg_s_` and refresh answers 200.
3. Kill switch and rollback: `THUMBGATE_LICENSE_REFRESH=off` (or unsetting the two variables) makes refresh answer 503; tokens already issued keep working until `exp`.

## Alternatives

- **Fail the checkout webhook when signing is unset:** rejected, it would block a paying buyer's key delivery on a configuration slip; the `legacySubscriptionKeys` counter finds such keys instead.
- **Rewrite the reuse path of `provisionApiKey` to upgrade existing keys to marker keys:** rejected here; it touches `orderId` idempotency and multi-key customers, is billing-critical, and is not needed to close the finding for new buyers (0 paying customers today).
- **Global request counter instead of per-IP:** rejected, see Limiter.
- **Issue tokens at checkout and `invoice.paid` instead of on pull:** needs Stripe period tracking and a delivery channel for renewals; pull-based refresh reuses the key store's `active` flag.
- **Return 404 for a missing key store:** rejected, see `loadKeyStoreChecked`.

## Files

- `scripts/license-issuer.js` (new): `issueProToken`, `isSigningConfigured`, `resolveTtlSeconds`, `resetProbeCache`, `setTrustedKeysForTests`.
- `scripts/billing.js`: marker prefix in `provisionApiKey` (new-key branch) and `rotateApiKey`; `loadKeyStoreChecked`; `getRefreshDecision`; exports.
- `src/api/server.js`: `getTrustedClientIp` and `limiterBucket` (exported), `buildIntakeAlertRateLimitKey` rebuilt on the first, the refresh route and limiter, `licenseRefresh` counters in `GET /v1/metrics/real`.
- `package.json`: add `scripts/license-issuer.js` to the published `files` list.
- `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`: set the pinned file-count constant to the value measured with `npm pack --dry-run --json` (`871 + labelAssets.length` form in package-boundary, `BASELINE_FILE_COUNT` in the ratchet, `CEILING` in public-core-boundary), and the byte ceiling if the measurement exceeds it.
- `tests/license-issuer.test.js` and `tests/license-refresh-route.test.js` (both new; the second also holds the `provisionApiKey`, `rotateApiKey`, `loadKeyStoreChecked` and `getRefreshDecision` cases, so no existing test file changes). Both are appended to the `test:license` script in `package.json` so `tests/test-suite-parity.test.js` stays green.
- `.changeset/signed-pro-keys-server.md` (patch).
- Protected file named by exact path: `scripts/billing.js`. `config/design-review-policy.json` is not changed.

## Detailed Implementation Plan

1. `scripts/license-issuer.js` and `tests/license-issuer.test.js`: throwaway Ed25519 pair generated in the test, injected through `trustedKeys`; cases: configured and unconfigured, base64 and PEM key, unknown kid (probe fails), `free` and unknown tier return null, TTL override only under `NODE_ENV=test`, token has `iat`, `exp - iat` of 604800, probe cache and reset.
2. `scripts/billing.js`: prefix rules and the two new functions. Tests: `tg_` with signing unset, `tg_s_` with signing set and kind `subscription` for a customer with no active key, `tg_` for credit packs, the existing key returned unchanged when one is active (a webhook replay returns the same key), `rotateApiKey` keeps a marker prefix and rotates `tg_pro_` to `tg_`, `getRefreshDecision` per rule including `tier` over `plan` and `remainingCredits` of 0, negative, null and undefined, `loadKeyStoreChecked` for missing, corrupt, non-object and valid files, and the mtime cache re-reading a changed file.
3. `src/api/server.js`: `getTrustedClientIp` (unit tests for the Railway and non-Railway cases, `X-Forwarded-For` ignored), the route, limiter, and counters. Route tests start the real server with a temp key store and a throwaway keypair, one case per table row: 429, 403 (legacy key, garbage, 129 characters, no store read), 503 (signing unset, kill switch, missing store, corrupt store), 404, 409 after `rotateApiKey`, 401 after `disableCustomerKeys`, 403 `not_paid`, 402, 200 with a token that the client's `verifyCountedToken` accepts for that key; the route answers without the global API key; the `Authorization` value appears nowhere in captured logs; `legacySubscriptionKeys` counts every active unmarked subscription key and is memoized for 60 seconds; the limiter buckets IPv6 by /64, rolls its window over, evicts the oldest entry at 10,000, sets `Retry-After`, and ignores `X-Forwarded-For` and (off Railway) `X-Real-IP`; row 5 needs a non-empty `customerId`; a `customer.subscription.deleted` webhook followed by a refresh returns 401; a credit-pack key later reused for a subscription stays unmarked and is counted; each response increments exactly its counter from the mapping above; `legacySubscriptionKeys` is `null` for an unhealthy store.
4. Publish plumbing, split so the parity and package tests never go red between commits: the commit for step 1 also adds `scripts/license-issuer.js` to the `package.json` `files` list, appends only `tests/license-issuer.test.js` to `test:license`, moves the three file-count ceilings and adds the changeset; the commit that creates `tests/license-refresh-route.test.js` (step 2) appends it to `test:license` in the same commit.
5. Verify: focused tests, `node scripts/pr-size-check.js`, `design-review-gate.js check --base origin/main --head HEAD`, then the draft PR flow with `Design-Doc: docs/designs/2026-12-22-signed-pro-keys-server.md` in the body.

## Risks and limits

- **Shape-based Pro survives for existing keys.** `provisionApiKey` returns an existing active key whatever its prefix. A buyer who first buys a credit pack (plain `tg_`) and then starts a subscription or trial gets that key back, flipped to `entitlementKind: subscription`, and keeps Pro after cancelling. The same holds for keys minted by SSO session restore and admin provisioning. This slice does not close that path; `legacySubscriptionKeys` counts it, and phase 2 (every key needs a token) is the fix.
- **"Active" is the key store flag.** Only `customer.subscription.deleted` disables a key. `past_due`, `unpaid`, `paused`, disputes and refunds leave it active and tokens keep flowing until Stripe cancels. A live Stripe status check at refresh is rejected for now (adds a network dependency to every renewal).
- **Store loss.** `loadKeyStore` returns an empty store for a missing or corrupt file and the next write replaces the file, so the health check cannot see a reset after any write. Effect: refresh answers 404 and holders keep Pro until `exp`; the `unknown` counter spiking is the canary. Making the writers refuse an unhealthy store is a pre-existing, separate fix.
- **Signing key in the web process.** The private key lives in the same process and environment as the public API, so any environment dump leaks it. Mitigation: it is read only inside `license-issuer.js`, never logged or returned; compromise response is the key rotation in the phase 1 doc.
- **A token is not bound to its key on the server** (a copied token works on any machine for up to 7 days; the client's `tokenFor` check is advisory). Binding is phase 2.
- **Marker keys authorize the hosted API** exactly like any other active key (`isAuthorized` accepts any active key in the store). That is unchanged and stated here so it is not mistaken for a new property.
- **`THUMBGATE_LICENSE_TTL_SECONDS`** is a test-only override gated on `NODE_ENV=test`; production must never run with that value.
- **A redirect would break the client:** it POSTs to `https://thumbgate.ai` directly; the staged check confirms the edge answers the POST without a 301.
- **Spoofed `X-Real-IP`:** the staged check sends a request with a forged `X-Real-IP` through the edge and confirms the limiter sees the edge's address.
- Not a risk of this slice: the unauthenticated `/portal?key=` URL path already exists and puts keys in URLs; it is out of scope.

## Accepted trade-offs

- A customer who already holds an active key keeps it and its shape-based Pro until phase 2; this slice only closes the path for new subscriptions and trials.
- Checkout-created keys carry no `plan` or `tier` today, so refresh issues `pro` tokens for them and a Team subscriber's token says `pro` until phase 2 or a follow-up stores the tier on the key.
- A subscription key minted without a marker because signing was briefly unset is a legacy key for good; the counter finds it and the owner can disable and reissue it.
- Counters reset on deploy (daily); the owner reads them right after any deploy and during the staged trial. Persisting them is out of scope.
- If thumbgate.ai turns out to sit behind a CDN that hides client addresses, many users share one limiter bucket; the first deploy checks this with one request through the real edge, and the `limited` counter shows it.
- Anyone holding a marker key can rotate it, as with any key today, so a leaked key can end the owner's other machines' renewals; recovery is the existing key re-send path.

<!-- design-review
verdict: GO
doc_sha256: d30aba2b62303d47c43ed2476061533d33dedd60b022466a0add107cf3e263ba
author_run: e2a94c48-05b0-5b39-9a6c-be776d0ff40b
stamped_at: 2026-12-22T06:45:47Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-22-signed-pro-keys-server/comprehension.md
report_sha256 comprehension: 3c182b0ee54ee2c0068adf5d0b7b42b852f14ec6fa9e5ddfe88052539cd3e7d7
review adversarial: docs/designs/reviews/2026-12-22-signed-pro-keys-server/adversarial.md
report_sha256 adversarial: 27b59c93eb13623fd28a065e38a8c72d303dc8f05367a4ad8d1e1fa2f36bc9d8
review readiness: docs/designs/reviews/2026-12-22-signed-pro-keys-server/readiness.md
report_sha256 readiness: 3d2371fec59799b6e1e265b0ae91b2b16fe0977ad522091292f7060995b6a0cb
-->
