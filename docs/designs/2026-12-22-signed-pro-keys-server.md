# Signed Pro keys, server slice: issue marker keys and answer `POST /v1/license/refresh`

## Overview

The client half of signed Pro keys is merged (PRs 6799 and 6804, design `docs/designs/2026-12-22-signed-pro-keys-phase1.md`, reviewed GO). A key shaped `tg_s_` plus 32 lowercase hex characters is a marker key: the client treats it as Pro only while a signed, expiring token for it sits in `~/.thumbgate/license.json`. Nothing on the server mints marker keys or signs tokens yet, so the client half is inert. This slice adds the server half. It stays switched off until the owner sets two Railway variables, so merging it changes no behavior in production. Terms (marker key, counted token, enforcement) are defined in the phase 1 doc.

## Problem

A buyer who starts a card trial or a subscription, cancels, and keeps using Pro is possible today because a `tg_` key is Pro by its shape alone, forever (the open Entire finding on PR 6779). The client can now demand a token that expires after 7 days. Without a server that issues such tokens only while the subscription is active and paid, there is nothing to demand, and no way for a cancelled subscription to lose local Pro.

## Plan

### Issuing marker keys (`scripts/billing.js`)

- `provisionApiKey`: in the new-key branch only (the branch that today ends in `` `tg_${crypto.randomBytes(16).toString('hex')}` ``), the prefix is `tg_s_` when `opts.entitlementKind === 'subscription'` and `isSigningConfigured()` is true; otherwise `tg_`. The reuse branches (an existing active key for the customer, an already-fulfilled `orderId`) are not touched: a customer with an active key keeps it, whatever its prefix. Credit packs, GitHub Marketplace and other sources never pass `entitlementKind: 'subscription'`, so they stay `tg_`.
- `rotateApiKey`: the new key keeps the marker prefix if and only if the old key is a marker key; a `tg_pro_`, `tg_` or other key rotates to `tg_` as today.
- Hosted authentication is unchanged: `validateApiKey` and bearer extraction look keys up by exact string, and no code requires the `tg_` prefix except the `tg_op_`, `tg_creator_`, `tg_ent_` and `tg_pro_` special cases, none of which match `tg_s_`.
- `loadKeyStoreChecked()` returns `{store, healthy}`. `healthy` is false when the file `resolveKeyStoreReadPath()` names does not exist, cannot be read, or does not parse to an object with an object `keys` field. An unhealthy store must never be answered with 404 (that would end Pro for every marker-key holder a week later after a volume problem), so the route turns it into 503. The parsed result is cached keyed by the file's mtime and size, so a flood of well-shaped requests parses the file once per file change.
- `getRefreshDecision(record, hasOtherActiveKey)` returns `{status, error, tier}` and is the only place the rules live (the table below, rows 5 to 9). The record's tier is its lowercased `tier` field if present, else its lowercased `plan`, else `pro`; when both are present and differ, `tier` wins. Known tiers are exactly `free`, `pro`, `team`, `enterprise`.
- `module.exports` gains `loadKeyStoreChecked` and `getRefreshDecision`.

### Signing (`scripts/license-issuer.js`, new)

`issueProToken({tier, customerId}, {env, now, trustedKeys})` signs a 7-day Ed25519 token with `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` (PEM, or base64 of a PEM) and `THUMBGATE_ENTITLEMENT_KID` using the existing `issueLicense` from `scripts/entitlement.js`, then verifies its own output against the shipped public keys (`verifyLicense`) and requires a verified `exp` and a tier that is not `free`. It returns `{token, exp}` or `null` and never logs or returns key material. `isSigningConfigured(env, {trustedKeys})` is true only when a probe token signs and verifies (cached 60 seconds), so a key whose kid is not shipped to clients counts as not configured. `THUMBGATE_LICENSE_TTL_SECONDS` (60 to 691200) is honored only when `NODE_ENV=test`. `resetProbeCache()` exists for tests.

### The route (`src/api/server.js`)

`POST /v1/license/refresh`, `Authorization: Bearer <key>`, body ignored, `Cache-Control: no-store`, handled in the route chain before the global API-key check (the `isAuthorized` 401 that precedes every protected route near the end of the chain), because the route authenticates by the marker key itself. It does not use the browser CORS or rate-limit-header helpers. The `Authorization` header is never logged. No file I/O happens before the shape check. Evaluation order:

| Order | Condition | Status and body |
| --- | --- | --- |
| 1 | per-IP limiter exceeded (120 per minute) | 429, `Retry-After: 60` |
| 2 | bearer missing, longer than 128 characters, or not `^tg_s_[0-9a-f]{32}$` | 403 `{error:'not_a_marker_key'}` (same for legacy and garbage) |
| 3 | `THUMBGATE_LICENSE_REFRESH=off`, signing not configured, or store unhealthy | 503 `{error:'license_unavailable'}` (one body; the server log line names the cause, never the key) |
| 4 | key not in the store | 404 `{error:'unknown_key'}` |
| 5 | record `active:false` and the same `customerId` has another active key | 409 `{error:'key_rotated'}` |
| 6 | record `active:false` | 401 `{error:'license_inactive'}` |
| 7 | tier is `free` or not one of `pro`, `team`, `enterprise` | 403 `{error:'not_paid'}` |
| 8 | `remainingCredits` is a number and `<= 0` (null or undefined means unlimited, as in `validateApiKey`) | 402 `{error:'credits_exhausted'}` |
| 9 | otherwise | 200 `{token, exp, tier}`; if `issueProToken` returns `null`, 503 `license_unavailable` |

Limiter: a `Map` from the client address to `{count, windowStart}` in one-minute fixed windows, capped at 10,000 entries with the oldest inserted entry evicted; it resets on deploy. The address comes from a new helper `getTrustedClientIp(req, env)`, extracted from `buildIntakeAlertRateLimitKey` (which keeps hashing its result): `X-Real-IP` when `RAILWAY_ENVIRONMENT_ID` or `RAILWAY_PROJECT_ID` is set and the header looks like an address, otherwise the socket peer. There is deliberately no global counter: it would let an attacker with well-shaped random keys starve real renewals.

Counters: `licenseRefresh: {ok, unauthorized, unknown, rotated, unavailable, limited, other, legacySubscriptionKeys}` added to the existing unauthenticated aggregate `GET /v1/metrics/real` payload. The first seven are in-memory integers that reset on deploy and carry no key, email or customer id. `legacySubscriptionKeys` is computed per request from the key store: active keys with `entitlementKind` `subscription` that do not match the marker shape and were created after the earliest marker key (so before signing is switched on it reads 0, and afterwards a nonzero value means a subscription key was minted while signing was unset).

Sequencing: the 14-day trial of PR 6779 and the existing card-less Team `trial_period_days` checkout must not be enabled in production before signing is configured and clients have adopted this release; otherwise trial keys are plain `tg_` keys that keep Pro after cancel. That is communicated to the owners of those paths; no code here enables or blocks them. The follow-up that ships a new public key must merge before signing is switched on (the shipped key `tgk_fd49d8ab2055` has unknown private-key custody).

### Switching on (owner steps, not part of the code)

1. A follow-up PR ships a new public key in `config/entitlement-public-keys.json` and waits for client adoption (at least 14 days, judged from npm downloads and `installVersions`).
2. The owner sets `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` and `THUMBGATE_ENTITLEMENT_KID` in Railway. From then on new subscription keys are `tg_s_` and refresh answers 200.
3. Kill switch and rollback: `THUMBGATE_LICENSE_REFRESH=off` (or unsetting the two variables) makes refresh answer 503; tokens already issued keep working until `exp`.

## Alternatives

- **Fail the checkout webhook when signing is unset:** rejected, it would block a paying buyer's key delivery on a configuration slip; the `legacySubscriptionKeys` counter finds such keys instead.
- **Rewrite the reuse path of `provisionApiKey` to upgrade existing keys to marker keys:** rejected here; it touches `orderId` idempotency and multi-key customers, is billing-critical, and is not needed to close the finding for new buyers (0 paying customers today).
- **Global request counter instead of per-IP:** rejected, see Limiter.
- **Issue tokens at checkout and `invoice.paid` instead of on pull:** needs Stripe period tracking and a delivery channel for renewals; pull-based refresh reuses the key store's `active` flag.
- **Return 404 for a missing key store:** rejected, see `loadKeyStoreChecked`.

## Files

- `scripts/license-issuer.js` (new): `issueProToken`, `isSigningConfigured`, `resolveTtlSeconds`, `resetProbeCache`.
- `scripts/billing.js`: marker prefix in `provisionApiKey` (new-key branch) and `rotateApiKey`; `loadKeyStoreChecked`; `getRefreshDecision`; exports.
- `src/api/server.js`: `getTrustedClientIp`, the refresh route and limiter, `licenseRefresh` counters in `GET /v1/metrics/real`.
- `package.json`: add `scripts/license-issuer.js` to the published `files` list.
- `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`: raise the pinned file-count ceiling by 1 (and the byte ceiling if measured above it).
- `tests/license-issuer.test.js`, `tests/license-refresh-route.test.js` (new), and additions to the existing billing tests for the prefix rules; the `test:license` script lists the new test files so `tests/test-suite-parity.test.js` stays green.
- `.changeset/signed-pro-keys-server.md` (patch).
- Protected file named by exact path: `scripts/billing.js`. `config/design-review-policy.json` is not changed.

## Detailed Implementation Plan

1. `scripts/license-issuer.js` and `tests/license-issuer.test.js`: throwaway Ed25519 pair generated in the test, injected through `trustedKeys`; cases: configured and unconfigured, base64 and PEM key, unknown kid (probe fails), `free` and unknown tier return null, TTL override only under `NODE_ENV=test`, token has `iat`, `exp - iat` of 604800, probe cache and reset.
2. `scripts/billing.js`: prefix rules and the two new functions. Tests: `tg_` with signing unset, `tg_s_` with signing set and kind `subscription` for a customer with no active key, `tg_` for credit packs, the existing key returned unchanged when one is active (a webhook replay returns the same key), `rotateApiKey` keeps a marker prefix and rotates `tg_pro_` to `tg_`, `getRefreshDecision` per rule including `tier` over `plan` and `remainingCredits` of 0, negative, null and undefined, `loadKeyStoreChecked` for missing, corrupt, non-object and valid files, and the mtime cache re-reading a changed file.
3. `src/api/server.js`: `getTrustedClientIp` (unit tests for the Railway and non-Railway cases, `X-Forwarded-For` ignored), the route, limiter, and counters. Route tests start the real server with a temp key store and a throwaway keypair, one case per table row: 429, 403 (legacy key, garbage, 129 characters, no store read), 503 (signing unset, kill switch, missing store, corrupt store), 404, 409 after `rotateApiKey`, 401 after `disableCustomerKeys`, 403 `not_paid`, 402, 200 with a token that the client's `verifyCountedToken` accepts for that key; the route answers without the global API key; the `Authorization` value appears nowhere in captured logs; `legacySubscriptionKeys` counts only keys created after the first marker key.
4. Publish plumbing: `package.json` files list, the three ceilings measured with `npm pack --dry-run --json`, the test script entries and the changeset.
5. Verify: focused tests, `node scripts/pr-size-check.js`, `design-review-gate.js check --base origin/main --head HEAD`, then the draft PR flow with `Design-Doc: docs/designs/2026-12-22-signed-pro-keys-server.md` in the body.

## Accepted trade-offs

- A customer who already holds an active key keeps it and its shape-based Pro until phase 2; this slice only closes the path for new subscriptions and trials.
- Checkout-created keys carry no `plan` or `tier` today, so refresh issues `pro` tokens for them and a Team subscriber's token says `pro` until phase 2 or a follow-up stores the tier on the key.
- A subscription key minted without a marker because signing was briefly unset is a legacy key for good; the counter finds it and the owner can disable and reissue it.
- Counters reset on deploy (daily); the owner reads them right after any deploy and during the staged trial. Persisting them is out of scope.
- If thumbgate.ai turns out to sit behind a CDN that hides client addresses, many users share one limiter bucket; the first deploy checks this with one request through the real edge, and the `limited` counter shows it.
- Anyone holding a marker key can rotate it, as with any key today, so a leaked key can end the owner's other machines' renewals; recovery is the existing key re-send path.
