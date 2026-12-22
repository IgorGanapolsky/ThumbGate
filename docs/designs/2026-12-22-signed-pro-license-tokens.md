# Signed, expiring Pro license tokens

Status: revision 1, before review. Author: Claude, the "Elephant" (full project context). Reviewers are fresh "Goldfish" subagents. Date: 22 Dec 2026. Owner: Igor Ganapolsky (`IgorGanapolsky`).
Builds on the draft `signed-trial-keys.md` from the pricing thread (PR 6779, Pro 14-day card trial). Brief: [concepts_brief.md](reviews/2026-12-22-signed-pro-license-tokens/concepts_brief.md).

## Overview

Today a cancelled Pro subscription or trial keeps working on the buyer's machine. Locally, `scripts/license.js` accepts any string that starts with `tg_` unless `THUMBGATE_ENFORCE_ENTITLEMENTS=1`. The verifier for signed Ed25519 tokens already exists (`scripts/entitlement.js`, public key `tgk_fd49d8ab2055` in `config/entitlement-public-keys.json`) but nothing issues a token: `issueLicense` is never called by the server and the hosted service has no signing key configured. This change makes the server issue short-lived signed tokens against the hosted key store, lets the CLI refresh them, and makes an installed token authoritative locally, so a cancelled subscription loses local Pro within one token lifetime. Enforcement stays off by default.

## Problem

1. The hosted entitlement ends on `customer.subscription.deleted` (`disableCustomerKeys` flips `active` to false in the key store), but the key the buyer holds is only a lookup handle. The local check never asks the server and never expires.
2. Because the local check is shape-only, a trial buyer can start the trial, cancel, and keep local Pro forever. Entire flagged this as a High on PR 6779 (trail 3020).
3. No server code path calls `issueLicense`, so a buyer cannot be given a verifiable token even when enforcement is wanted.
4. Turning enforcement on globally today would reject every existing legacy `tg_` key (owner and test keys only; 0 paying customers on 2026-12-21) and add no refresh path for new buyers.

## Plan

### Token lifetime and source of truth

The key store `active` flag stays the single source of truth for "is this buyer entitled". A token is a short-lived signed copy of that fact: tier, customerId, keyId, `iat`, `exp = iat + 7 days` (constant `LICENSE_TOKEN_TTL_SECONDS`). For a trial key whose store metadata has a trial end, `exp` is `min(iat + 7d, trialEnd + 3d grace)`. We do not track billing periods. A cancel disables the key, the next refresh is refused, and the last token dies within 7 days. `invoice.paid` needs no new handler: renewal is "the key is still active when the CLI refreshes". If a card fails at trial end Stripe ends or cancels the subscription and sends `customer.subscription.deleted` (existing path); no new webhook is required.

### Issuing

New `scripts/license-issuer.js` exports `issueProToken(keyMeta, {now})`. It reads the private key from `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` (PEM, or base64 of PEM) and the key id from `THUMBGATE_ENTITLEMENT_KID` (default: `activeKid` in the shipped public keyset). It calls `issueLicense`, then self-verifies the result with `verifyLicense` against the shipped public keys and returns `null` when the key is unset, malformed or does not match any trusted public key, so a wrong key can never hand out tokens that clients reject. It never logs, returns or throws the key material.

New route `POST /v1/license/refresh` in `src/api/server.js`: bearer API key; `validateApiKey` must be valid; response `{ token, exp, tier }` with `Cache-Control: no-store`. Invalid or disabled key: 401 `{ error: 'license_inactive' }`. Signing not configured: 503 `{ error: 'license_signing_unavailable' }` (clients keep what they have). Rate limited per key with the existing limiter.

At `checkout.session.completed` provisioning nothing changes for the buyer's key; the trial activation email and success page keep showing the key. First token comes from the CLI's first refresh, which `thumbgate pro --activate` now performs immediately.

### Local behavior (`scripts/license.js`, `scripts/pro-local-dashboard.js`, `bin/cli.js`)

- `saveLicense` and `thumbgate pro --activate` store `{ key, token, tokenExp, savedAt }`. After saving the key, activation calls the refresh endpoint and stores the token. Offline or 503 at activation: key is saved without a token (legacy behavior).
- `thumbgate pro --refresh`: calls the endpoint with the stored key and rewrites the token. On 401 it deletes the stored token and prints that the subscription is inactive.
- Once a day the existing runtime update slot (`scripts/runtime-auto-update.js`) calls the same refresh when a token exists and is within 3 days of expiry. Failure to reach the network is silent and keeps the current token.
- `verifyLicense` in `scripts/license.js` becomes token-bound: when `~/.thumbgate/license.json` has a `token` that is correctly signed by a trusted key but expired, the install is not Pro, even if the `key` field has a legacy shape and enforcement is off. A file with no token behaves exactly as today. This is the only default-behavior change and it only affects installs that were activated against a signing-enabled server.
- Signed tokens that verify keep working as today (steps 1 to 4 of `verifyLicense`).

### Rotation

The shipped keyset already supports several `kid`s. Rotate by adding a new public key to `config/entitlement-public-keys.json` in a release, waiting until installs are on that release (the existing install-version metric), then setting `THUMBGATE_ENTITLEMENT_KID` and the private key in Railway. Old tokens signed by the previous kid stay valid until they expire (at most 7 days). Remove the old public key one release later. Tokens signed by a kid unknown to an old client are rejected as `unknown_key_id`, which is why public keys ship first.

### Offline use

A laptop offline up to 7 days keeps Pro. Longer, and `verifyLicense` reports expired, and `thumbgate pro --refresh` explains how to reconnect. This is a stated product limit, not a bug.

### Enforcement switch-on plan (not part of this change)

`THUMBGATE_ENFORCE_ENTITLEMENTS` stays off by default. Steps for the owner to approve later: (1) signing key set in Railway and `/v1/license/refresh` verified live with a real trial; (2) one release where a legacy `tg_` key without a token prints a one-line warning; (3) check the installs metric for legacy-key Pro installs; (4) flip the default in a separate PR. The 7-day local reverse trial (`isInTrialPeriod`) is by install age and is not touched.

### Limits stated honestly

The check runs client-side in an MIT package, so it stops honest free-riding and cancelled keys, not a user who patches the source (see the header of `scripts/entitlement.js`). The signing key is never in the repo, tests use a throwaway keypair generated at runtime.

## Alternatives

- **Issue the token only at checkout and on `invoice.paid`** (the draft's step 1 and 2). Needs Stripe period tracking, an email or portal channel to deliver renewed tokens, and still leaves a refresh path for offline-then-online users. The refresh-on-demand design reuses the key store flag and needs one route.
- **Turn on `THUMBGATE_ENFORCE_ENTITLEMENTS` by default.** Breaks every legacy key at once with no way to obtain a token; rejected until the switch-on plan above is done.
- **Local call to the hosted API on every Pro check.** Slows every hook and breaks offline use; tokens are checked locally on purpose.
- **Long-lived tokens (one year).** Cancelled buyers keep Pro for a year; rejected.

## Files

- `docs/designs/2026-12-22-signed-pro-license-tokens.md` (this doc) and `docs/designs/reviews/2026-12-22-signed-pro-license-tokens/`
- `scripts/license-issuer.js` (new)
- `scripts/billing.js` (export a `getKeyMetaForRefresh` helper that returns active key metadata; no webhook change)
- `src/api/server.js` (new `POST /v1/license/refresh`)
- `scripts/license.js` (token-bound expiry)
- `scripts/pro-local-dashboard.js` (`saveLicense` stores token)
- `bin/cli.js` (`pro --activate` fetches token, new `pro --refresh`)
- `scripts/runtime-auto-update.js` (daily refresh slot)
- `tests/license-issuer.test.js`, `tests/license-token-bound.test.js` (new)
- `.changeset/signed-pro-license-tokens.md`

## Detailed Implementation Plan

1. `license-issuer.js`: `loadPrivateKey(env)` (accept PEM or base64 PEM), `issueProToken(meta, {now, env, trustedKeys})`, self-verify with `verifyLicense`, return `{token, exp}` or null.
2. `billing.js`: `getKeyMetaForRefresh(apiKey)` wraps `validateApiKey` and returns `{tier, customerId, trialEndAt}` or null when inactive. Read trial end from store metadata if present, else none.
3. `server.js`: route handler under the existing bearer parsing; rate limit via existing limiter; always `no-store`.
4. `license.js`: in step 4, when `data.token` is a string, run `verifySignedCandidate`; if it is invalid with reason `expired`, return `{valid:false, reason:'license_expired'}` before the legacy fallback. Invalid-signature tokens are ignored (treated as no token) so a corrupt file cannot lock out a legacy key.
5. `pro-local-dashboard.js`/`cli.js`: store token; `--refresh`; 401 clears token.
6. Tests: throwaway Ed25519 pair per test run. Cases: issue/verify round trip; wrong key returns null; refresh 200 for active key, 401 after `disableCustomerKeys`; expired token plus legacy key is not Pro; no token plus legacy key still Pro (default unchanged); enforcement on rejects legacy; token with unknown kid ignored; no private key means 503 and no token.

## Accepted trade-offs

- Up to 7 days of local Pro after cancel. Chosen over per-check network calls.
- Installs activated before this ships have no token and stay grandfathered until the enforcement switch-on.
