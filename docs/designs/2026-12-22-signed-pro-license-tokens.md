# Signed, expiring Pro license tokens

Status: revision 2, after comprehension round 1 (NO-GO) and adversarial round 1 (NO-GO): the 401 path restored permanent Pro, the trial-end cap was dead or harmful, and terms were undefined. Author: Claude, the "Elephant" (full project context). Reviewers are fresh "Goldfish" subagents. Date: 22 Dec 2026. Owner: Igor Ganapolsky (`IgorGanapolsky`).
Builds on the draft `signed-trial-keys.md` from the pricing thread (PR 6779, Pro 14-day card trial). Brief: [concepts_brief.md](reviews/2026-12-22-signed-pro-license-tokens/concepts_brief.md).

## Terms

- **Key store**: `loadKeyStore()` in `scripts/billing.js`, the hosted JSON store of API keys (`active`, `customerId`, `plan`, `installId`). Lives on the Railway service volume.
- **Hosted service**: the Railway app at thumbgate.ai running `src/api/server.js`.
- **Legacy key**: any string accepted by `isLegacyKeyFormat` in `scripts/license.js` (`tg_`, `tg_pro_`, or `name_<24+ hex>`). The key is a handle, not a proof.
- **Signed token**: compact EdDSA token from `issueLicense` (`scripts/entitlement.js`). `kid` is the signing-key id in the token header. `customerId` identifies the buyer. All times in tokens are Unix seconds.
- **Token-bound install**: a local install whose `~/.thumbgate/license.json` has ever received a signed token (marker `tokenBound: true`).
- **Update slot**: the once-a-day detached check in `scripts/runtime-auto-update.js`.
- **Install-version metric**: `installVersions` in `GET /v1/metrics/real`.
- PR 6779 is the Pro 14-day card trial in the ThumbGate repo; Entire trail 3020 holds the High finding about it.

## Goals and non-goals

Goals: a Pro or trial buyer who cancels loses local Pro within 7 days on the normal path; no existing install changes behavior unless it is activated against a signing-enabled server; the private key never touches the repo.
Non-goals: stopping a user who edits the files or the source (this check is client-side, see the header of `scripts/entitlement.js`); per-install seat limits; flipping enforcement; setting the Railway secret (owner only).

## Overview

Today a cancelled Pro subscription or trial keeps working on the buyer's machine. Locally, `scripts/license.js` accepts any string that starts with `tg_` unless `THUMBGATE_ENFORCE_ENTITLEMENTS=1`. The verifier for signed Ed25519 tokens already exists (`scripts/entitlement.js`, public key `tgk_fd49d8ab2055` in `config/entitlement-public-keys.json`) but nothing issues a token: `issueLicense` is never called by the server and the hosted service has no signing key configured. This change makes the server issue short-lived signed tokens against the hosted key store, lets the CLI refresh them, and makes an installed token authoritative locally, so a cancelled subscription loses local Pro within one token lifetime. Enforcement stays off by default.

## Problem

1. The hosted entitlement ends on `customer.subscription.deleted` (`disableCustomerKeys` flips `active` to false in the key store), but the key the buyer holds is only a lookup handle. The local check never asks the server and never expires.
2. Because the local check is shape-only, a trial buyer can start the trial, cancel, and keep local Pro forever. Entire flagged this as a High on PR 6779 (trail 3020).
3. No server code path calls `issueLicense`, so a buyer cannot be given a verifiable token even when enforcement is wanted.
4. Turning enforcement on globally today would reject every existing legacy `tg_` key (owner and test keys only; 0 paying customers on 2026-12-21) and add no refresh path for new buyers.

## Plan

### Token lifetime and source of truth

The key store `active` flag is the single source of truth. A token is a short-lived signed copy: `tier`, `customerId`, `kid`, `iat`, `exp = iat + 604800` (7 days, `LICENSE_TOKEN_TTL_SECONDS`). We do not cap by trial end and add no webhook: trial end is not persisted on the key record today, and a stale cap would lock out a converting customer. A cancel, or a trial that ends unpaid, ends with Stripe's `customer.subscription.deleted` (existing `disableCustomerKeys` path). A subscription that is only `past_due` keeps its key until Stripe's retry settings cancel it (accepted, see trade-offs). The issuer refuses to emit a token without `exp`.

### Issuing

New `scripts/license-issuer.js`, `issueProToken(meta, {now, env, trustedKeys})`: reads `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` (PEM or base64 PEM) and `THUMBGATE_ENTITLEMENT_KID` (default `activeKid` from `config/entitlement-public-keys.json`), signs with `issueLicense`, self-verifies with `verifyLicense` against the shipped public keys, and returns `{token, exp}` or `null` when the key is unset, malformed, mismatched, or the token lacks `exp`. It never logs or returns key material.

New `POST /v1/license/refresh` in `src/api/server.js`. Bearer API key, body ignored.
- A per-IP limiter (in-memory sliding window, 30 requests per minute, 429 beyond) runs before the key store is read, so unauthenticated spam cannot amplify into disk reads. A second per-key window allows 10 per minute.
- Unknown key and disabled key return the same 401 body `{error:'license_inactive'}`. Keys are 24+ hex characters, so guessing is infeasible and the IP limiter bounds attempts.
- Valid key with `credits_exhausted`: 402 `{error:'credits_exhausted'}`; the client keeps its token and tells the user.
- Signing not configured: 503 `{error:'license_signing_unavailable'}`; the client keeps what it has.
- Success: `{token, exp, tier}` (Unix seconds), `Cache-Control: no-store`.

### Local behavior

All writers of `~/.thumbgate/license.json` (`saveLicense` in `scripts/pro-local-dashboard.js`, `activateLicense` in `scripts/license.js`, and the refresh code) go through one helper `writeLicenseFile(path, patch)` that merges onto the existing file and writes atomically (temp file in the same directory, then rename). Re-activating the same key never drops an existing token or marker.

File fields: `key`, `token`, `tokenExp`, `tokenBound`, `revoked`, `lastSeen` (Unix seconds), `savedAt`, `version`.

- **Activation** (`thumbgate pro --activate`): save the key, then call refresh. On success store `token`, `tokenExp`, and set `tokenBound: true`. Offline or 503: the key is saved without a token, and the update slot retries once a day while the file has a legacy key, no token and no `revoked` flag, so a trial buyer who activated offline is bound on the next online day.
- **`thumbgate pro --refresh`** and the **update slot**: refresh when there is a token within 3 days of expiry, or no token yet (above). On 401: set `revoked: true`, keep the file, key and `tokenBound`, and print that the subscription is inactive. On 402, 429, 503 or no network: change nothing.
- **Verification (`verifyLicense` in `scripts/license.js`)** keeps its existing order: (1) env `THUMBGATE_LICENSE`, (2) other ThumbGate env keys, (3) `~/.config/thumbgate/license.json` signed token, (4) `~/.thumbgate/license.json`. Only step 4 changes. If the file has `tokenBound: true` or `revoked: true`, it is valid only when `token` verifies, has `exp`, and is not expired by the clock rule; the legacy `key` fallback is never used for such a file. Otherwise (no marker, no token) behavior is exactly as today. A token with a bad signature or unknown `kid` counts as no token for an unbound file (a corrupt file must not lock out a legacy key) and as invalid for a bound file (bound installs fail closed to non-Pro until refreshed).
- **Clock rule**: every successful verification writes `lastSeen` (at most once an hour). If `now < lastSeen - 86400` the token counts as expired, so winding the clock back does not extend it.
- **Expiry warning**: `thumbgate pro` prints "Pro license refreshes by <date>, run `thumbgate pro --refresh`" when under 2 days remain.

Honest bypasses: the env vars in steps 1 and 2 still accept legacy keys while enforcement is off, and a user can delete the `tokenBound` marker or the file. That is the same effort as patching the MIT source and is closed only by the enforcement switch-on plan below, plus server-side gating of hosted features (already tied to the key store).

### Key custody and rotation

The owner generates or supplies the private key and pastes it into Railway (owner-only step). The repo and tests never contain it; tests generate a throwaway pair. The public key `tgk_fd49d8ab2055` already ships; if its private half is unavailable, generate a new pair and ship the new public key first in a release. Rotate: add the new public key to `config/entitlement-public-keys.json`, release, wait until the install-version metric shows most installs on that release, then change `THUMBGATE_ENTITLEMENT_KID` and the private key in Railway. Old tokens stay valid until their `exp`. Compromise runbook: rotate as above and remove the old public key in the next release; tokens minted with a leaked key die within 7 days of the old public key leaving the keyset on updated installs. A denylist is a non-goal.

### Offline use

A laptop offline up to 7 days keeps Pro. Past that, a bound install is non-Pro until `thumbgate pro --refresh` succeeds, with the expiry warning beforehand.

### Enforcement switch-on plan (not part of this change)

`THUMBGATE_ENFORCE_ENTITLEMENTS` stays off. For owner approval later: (1) signing key set and `/v1/license/refresh` verified live with a real trial; (2) a release that warns when a legacy key has no token; (3) read the install-version metric and the count of legacy-only Pro installs; (4) flip the default in a separate PR. The 7-day local reverse trial (`isInTrialPeriod` in `scripts/rate-limiter.js`, by install age) is untouched.

## Alternatives

- **Issue tokens only at checkout and `invoice.paid`** (the pricing thread's draft). Needs Stripe period tracking and a delivery channel for renewed tokens. Refresh-on-demand reuses the key-store flag and one route.
- **Cap by trial end** (the draft). Trial end is not stored; storing it needs a conversion handler or paying customers are locked out. Dropped.
- **Server-side gating of paid features.** The only wall, and already how hosted features work; local Pro features (rule cap, recall) run in the user's process, so tokens are the best local control short of that.
- **Enforcement on by default.** Breaks every legacy key with no way to obtain a token; rejected until the switch-on plan.
- **Per-check network call.** Slows every hook and breaks offline use.
- **One-year tokens.** Cancelled buyers keep Pro for a year.

## Files

- `docs/designs/2026-12-22-signed-pro-license-tokens.md` (this doc) and `docs/designs/reviews/2026-12-22-signed-pro-license-tokens/`
- `scripts/license-issuer.js` (new)
- `scripts/license-file.js` (new: `writeLicenseFile`, atomic merge)
- `scripts/billing.js` (export `getKeyMetaForRefresh`, no webhook change)
- `src/api/server.js` (route and limiter)
- `scripts/license.js` (bound-install verification, clock rule, `activateLicense` uses the helper)
- `scripts/pro-local-dashboard.js` (`saveLicense` uses the helper)
- `bin/cli.js` (`pro --activate` refresh, `pro --refresh`, expiry warning)
- `scripts/runtime-auto-update.js` (daily refresh)
- `tests/license-issuer.test.js`, `tests/license-token-bound.test.js` (new)
- `.changeset/signed-pro-license-tokens.md`

## Detailed Implementation Plan

1. `license-issuer.js` as above, plus `loadPrivateKey(env)`.
2. `license-file.js`: read-merge-write with temp file and `fs.renameSync`; a missing or torn file is treated as empty.
3. `billing.js`: `getKeyMetaForRefresh(apiKey)` returns `{status:'active'|'inactive'|'credits_exhausted', tier, customerId}` from `validateApiKey`.
4. `server.js`: limiter helper, route, constant 401.
5. `license.js`: bound-file branch in step 4, clock rule, `lastSeen`.
6. CLI and update slot as above.
7. Tests (throwaway Ed25519 pair): issue/verify round trip; wrong key returns null; no-`exp` refused; refresh 200 for an active key; 401 after `disableCustomerKeys` and the file ends `revoked` with the key kept; 402 for credits_exhausted leaves the token; expired token with legacy key on a bound file is not Pro; unbound legacy file still Pro (default unchanged); re-activation keeps the token; offline activation then later bind; clock rollback; bad-signature token on unbound and bound files; torn file; enforcement on rejects legacy; no private key gives 503 and no token; 429 on the limiter.

## Accepted trade-offs

- Up to 7 days of local Pro after cancel; `past_due` subscriptions keep Pro until Stripe cancels them.
- Installs activated before this ships stay grandfathered until the switch-on.
- Env-var and file-deletion bypasses remain while enforcement is off (listed above).
- One key can refresh from many machines; seat limits are a non-goal.
