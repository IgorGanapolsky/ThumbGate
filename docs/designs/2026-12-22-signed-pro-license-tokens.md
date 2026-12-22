# Signed, expiring Pro license tokens

Status: revision 3 (history: rev 2 fixed the 401-restores-Pro hole; rev 3 fixes the 401-revokes-unbound-installs hole found in round 2). Author: Claude, the "Elephant" (full project context). Reviewers are fresh "Goldfish" subagents. Date: 22 Dec 2026. Owner: Igor Ganapolsky (`IgorGanapolsky`).
Builds on the draft `signed-trial-keys.md` from the pricing thread (PR 6779, Pro 14-day card trial). Brief: [concepts_brief.md](reviews/2026-12-22-signed-pro-license-tokens/concepts_brief.md).

## Terms

- **Key store**: `loadKeyStore()` in `scripts/billing.js`, the hosted JSON store of API keys (`active`, `customerId`, `plan`, `installId`). Lives on the Railway service volume.
- **Hosted service**: the Railway app at thumbgate.ai running `src/api/server.js`.
- **Legacy key**: any string accepted by `isLegacyKeyFormat` in `scripts/license.js` (`tg_`, `tg_pro_`, or `name_<24+ hex>`). The key is a handle, not a proof.
- **Signed token**: compact EdDSA token from `issueLicense` (`scripts/entitlement.js`). `kid` is the signing-key id in the token header. `customerId` identifies the buyer. All times in tokens are Unix seconds.
- **Token-bound install**: a local install whose `~/.thumbgate/license.json` has ever received a signed token (marker `tokenBound: true`).
- **Update slot**: the once-a-day detached check in `scripts/runtime-auto-update.js`.
- **Install-version metric**: `installVersions` in `GET /v1/metrics/real`.
- PR 6779 is the open (unmerged) Pro 14-day card trial in the ThumbGate repo. Entire is the PR review service whose trail 3020 holds the High finding "start trial, cancel, keep local Pro". The pricing thread's draft is `/mnt/project-files/designs/signed-trial-keys.md` (project files, not in the repo).
- **`credits_exhausted`**: `validateApiKey` returns this when a key's metered `remainingCredits` is 0 (credit-pack keys). It says nothing about a subscription, so it never revokes.
- **`~/.config/thumbgate/license.json`**: an existing, user-placed file for a signed token (step 3 of `verifyLicense`). The CLI never writes it. A valid signed token there grants Pro on any install, as the verifier already does today.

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

The key store `active` flag is the single source of truth. A token is a short-lived signed copy: `tier`, `customerId`, `kid`, `iat`, `exp = iat + 604800` (7 days, `LICENSE_TOKEN_TTL_SECONDS`). Tier mapping: store `tier`/`plan` of `team` or `enterprise` map to that tier, everything else on an active key maps to `pro` (a null tier on a paid key must not become `free`); the issuer's self-verify requires the verified tier to be not `free`. We do not cap by trial end and add no webhook: trial end is not persisted on the key record today, and a stale cap would lock out a converting customer. A cancel, or a trial that ends unpaid, ends with Stripe's `customer.subscription.deleted` (existing `disableCustomerKeys` path). A subscription that is only `past_due` keeps its key until Stripe's retry settings cancel it (accepted, see trade-offs). The issuer refuses to emit a token without `exp`.

### Issuing

New `scripts/license-issuer.js`, `issueProToken(meta, {now, env, trustedKeys})`: reads `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` (PEM or base64 PEM) and `THUMBGATE_ENTITLEMENT_KID` (default `activeKid` from `config/entitlement-public-keys.json`), signs with `issueLicense`, self-verifies with `verifyLicense` against the shipped public keys, and returns `{token, exp}` or `null` when the key is unset, malformed, mismatched, or the token lacks `exp`. It never logs or returns key material.

New `POST /v1/license/refresh` in `src/api/server.js`. Bearer API key, body ignored.
- A per-IP abuse limiter (in-memory sliding window, 120 requests per minute, 429 with `Retry-After`) runs before the key store is read. The client IP comes from the same trusted-proxy helper the server already uses for other public routes; the window resets on deploy, which is acceptable for an abuse guard. A per-key window allows 10 per minute. Clients back off on 429 and never retry more than once a day, so a shared bucket cannot strand a bound install for the 7-day token life.
- Unknown key and disabled key return the same 401 body `{error:'license_inactive'}`. Generated keys are `tg_` plus 32 hex, so guessing is infeasible.
- A key-store load error returns 503 `{error:'license_store_unavailable'}`, never 401 (`loadKeyStore` returns an empty store on read failure, so the route checks a load-health flag first).
- Kill switch: `THUMBGATE_LICENSE_REFRESH=off` on the server makes the route return 503 without touching keys.
- Valid key with `credits_exhausted`: 402 `{error:'credits_exhausted'}`; the client keeps its token and tells the user.
- Signing not configured: 503 `{error:'license_signing_unavailable'}`; the client keeps what it has.
- Success: `{token, exp, tier}` (Unix seconds), `Cache-Control: no-store`.

### Local behavior

All writers of `~/.thumbgate/license.json` (`saveLicense` in `scripts/pro-local-dashboard.js`, `activateLicense` in `scripts/license.js`, and the refresh code) go through one helper `writeLicenseFile(path, patch)` that merges onto the existing file and writes atomically (temp file in the same directory, then rename). Re-activating the same key never drops an existing token or marker. Because the read-merge-rename can still lose updates between concurrent processes, writers take the directory-lock pattern `withKeyStoreLock` uses in `scripts/billing.js` (a lock file next to the target), and the file is written with mode 0600 since the token is a bearer credential for up to 7 days.

File fields: `key`, `token`, `tokenExp`, `tokenBound`, `bindPending`, `revoked`, `savedAt`, `version`. (`saveLicense` serves the local Pro dashboard, `thumbgate pro`.)

- **Activation** (`thumbgate pro --activate`) is the only way an install becomes token-bound. It saves the key, then calls refresh. On success it stores `token`, `tokenExp`, `tokenBound: true`. If the call fails (offline, 503, 429), the file is saved with `bindPending: true`; the update slot retries once a day for files with `bindPending`, and clears it on success. Existing installs (a legacy key already in the file before this release, no `bindPending`) are never touched by the slot and never become bound or revoked unless the user runs `--activate` or `--refresh` themselves. This keeps the grandfathering promise.
- **`thumbgate pro --refresh`** and the **update slot** (for bound or `bindPending` files): refresh when there is no valid token or it is within 3 days of expiry (token life minus 3 days). Outcomes: 200 stores the new token only after it verifies locally against the shipped keys (a token with an unknown `kid` or bad signature never replaces a working one), sets `tokenBound`, clears `bindPending` and `revoked`, and resets `lastSeen`. A 401 counts only when the response is the exact body `{error:'license_inactive'}` over HTTPS from the canonical API host, and only for a file that is `tokenBound`: it sets `revoked: true` and keeps the file and key. A 401 for an unbound file only prints "key not active on the server" and changes nothing, so owner and test keys that are not in the hosted store keep working. Any other status (402, 404, 429, 5xx) or network error changes nothing. A revoked install recovers by any later successful refresh (for example after resubscribing; the daily slot keeps trying for bound files, and `--refresh` and `--activate` work on revoked files).
- **Verification (`verifyLicense` in `scripts/license.js`)** keeps its existing order: (1) env `THUMBGATE_LICENSE`, (2) other ThumbGate env keys, (3) `~/.config/thumbgate/license.json` signed token, (4) `~/.thumbgate/license.json`. Only step 4 changes. If the file has `tokenBound: true` or `revoked: true`, it is valid only when `token` verifies, has `exp`, has `exp - iat <= 604800 + 86400`, and is not expired by the clock rule; the legacy `key` fallback is never used for such a file. Otherwise behavior is exactly as today. A token with a bad signature or unknown `kid` counts as no token for an unbound file and as invalid for a bound file. Verification never throws and never blocks on file errors (read-only home, torn file): errors mean "treat as today's behavior" for unbound files and "not Pro" for bound ones. The other verifier, `requireEntitlement` in `scripts/entitlement.js` (used by gated features once enforcement is on), is unchanged by this PR; the switch-on plan adds the same `exp` rules there.
- **Clock rule**: `lastSeen` lives in a separate file `~/.thumbgate/license-clock.json` (so hook-time writes cannot race the license file), is written at most once an hour as `min(now, previous + 86400)` so a one-off forward jump cannot lock a user out for long, and is reset to `now` by every successful refresh. If `now < lastSeen - 86400` the token counts as expired. `lastSeen` is unsigned and user-editable; it only stops casual clock rollback.
- **Expiry warning**: `thumbgate pro` prints "Pro license refreshes by <date>, run `thumbgate pro --refresh`" when under 2 days remain.

Honest bypasses and gaps: the env vars in steps 1 and 2 still accept legacy keys while enforcement is off; a user can delete the `tokenBound` marker or the file; and an install that never reaches the server (offline activation, firewalled, CI, updater disabled) stays on its legacy key. Fail-closed applies only to bound installs. That is the same effort as patching the MIT source and is closed only by the enforcement switch-on plan below, plus server-side gating of hosted features (already tied to the key store).

### Key custody and rotation

The owner generates or supplies the private key and pastes it into Railway (owner-only step). The repo and tests never contain it; tests generate a throwaway pair. The public key `tgk_fd49d8ab2055` already ships; if its private half is unavailable, generate a new pair and ship the new public key first in a release. Rotate: add the new public key to `config/entitlement-public-keys.json`, release, wait until the install-version metric shows at least 90% of active installs on that release (the owner decides when to proceed), then change `THUMBGATE_ENTITLEMENT_KID` and the private key in Railway. Old tokens stay valid until their `exp`. Rotation cannot strand a bound install because a refreshed token is stored only after it verifies locally; an outdated client keeps its working token until it expires, then refreshes after updating. Compromise runbook: only removing the old public key from the shipped keyset bounds a compromise (a forged token can choose its own `exp`, and outdated installs trust the old key until they update). Forging gains nothing while legacy keys work, so this matters only once enforcement is on, which is why the switch-on plan adds the `exp` and `exp - iat` checks to `entitlement.verifyLicense` first. Audit what has ever been signed under `tgk_fd49d8ab2055` before reusing it; if its private half is unavailable or its custody is unknown, generate a new pair. A denylist is a non-goal.

### Offline use

A laptop offline up to 7 days keeps Pro. Past that, a bound install is non-Pro until `thumbgate pro --refresh` succeeds. The expiry warning appears when the user runs `thumbgate pro` or the status line, so a rarely-used laptop may not see it; the update slot also refreshes any time it runs while online.

### Enforcement switch-on plan (not part of this change)

`THUMBGATE_ENFORCE_ENTITLEMENTS` stays off. For owner approval later: (1) signing key set and `/v1/license/refresh` verified live with a real trial; (2) a release that warns when a legacy key has no token; (3) read the install-version metric and the count of legacy-only Pro installs; (4) flip the default in a separate PR. The 7-day local reverse trial (`isInTrialPeriod` in `scripts/rate-limiter.js`, by install age) is untouched.

## Success metrics and rollout

Server counters (existing telemetry path): refresh 200/401/402/429/503 counts, bound installs, `revoked` transitions. Success: cancel-to-local-loss latency under 7 days in a staged test (trial, cancel, observe), zero 401s for active keys in the first week, zero change for unbound installs. Rollout: ship the code with signing unconfigured (route returns 503, clients change nothing); the owner sets the Railway key; verify with a real trial; `THUMBGATE_LICENSE_REFRESH=off` is the kill switch. A bound install stays bound after a kill switch, but fails closed only after its token expires. Load is a few requests per install per week plus one signature each.

## Alternatives

- **Issue tokens only at checkout and `invoice.paid`** (the pricing thread's draft). Needs Stripe period tracking and a delivery channel for renewed tokens. Refresh-on-demand reuses the key-store flag and one route.
- **Cap by trial end** (the draft). Trial end is not stored; storing it needs a conversion handler or paying customers are locked out. Dropped.
- **Server-side gating of paid features.** The only wall, and already how hosted features work; local Pro features (rule cap, recall) run in the user's process, so tokens are the best local control short of that.
- **Enforcement on by default.** Breaks every legacy key with no way to obtain a token; rejected until the switch-on plan.
- **Per-check network call, or online check with a cached grace period.** Slows every hook (a cold hook is about 140 ms today per `docs/designs/2026-12-01-warm-gate-daemon.md`) and breaks offline use; the 7-day token is the cached grace period without the per-check call.
- **Longer tokens for Team and Enterprise.** Possible later by tier; not needed now.
- **One-year tokens.** Cancelled buyers keep Pro for a year.

## Files

- `docs/designs/2026-12-22-signed-pro-license-tokens.md` (this doc) and `docs/designs/reviews/2026-12-22-signed-pro-license-tokens/`
- `scripts/license-issuer.js` (new)
- `scripts/license-file.js` (new: `writeLicenseFile` with lock and atomic merge, clock file helpers)
- `scripts/billing.js` (export `getKeyMetaForRefresh`, no webhook change)
- `src/api/server.js` (route and limiter)
- `scripts/license.js` (bound-install verification, clock rule, `activateLicense` uses the helper)
- `scripts/pro-local-dashboard.js` (`saveLicense` uses the helper)
- `bin/cli.js` (`pro --activate` refresh, `pro --refresh`, expiry warning)
- `scripts/runtime-auto-update.js` (daily refresh for `bindPending` and bound files)
- `tests/license-issuer.test.js`, `tests/license-token-bound.test.js` (new)
- `.changeset/signed-pro-license-tokens.md`

## Detailed Implementation Plan

1. `license-issuer.js` as above, plus `loadPrivateKey(env)`.
2. `license-file.js`: read-merge-write with temp file and `fs.renameSync`; a missing or torn file is treated as empty.
3. `billing.js`: `getKeyMetaForRefresh(apiKey)` returns `{status:'active'|'inactive'|'credits_exhausted', tier, customerId}` from `validateApiKey`.
4. `server.js`: limiter helper, route, constant 401.
5. `license.js`: bound-file branch in step 4, clock rule, `lastSeen`.
6. CLI and update slot as above.
7. Tests (throwaway Ed25519 pair): issue/verify round trip; wrong key returns null; no-`exp` refused; refresh 200 for an active key; 401 after `disableCustomerKeys` and the file ends `revoked` with the key kept; 402 for credits_exhausted leaves the token; expired token with legacy key on a bound file is not Pro; unbound legacy file still Pro (default unchanged); re-activation keeps the token; offline activation then later bind; clock rollback; bad-signature token on unbound and bound files; torn file; enforcement on rejects legacy; no private key gives 503 and no token; 429 on the limiter; 401 on an unbound install changes nothing; 401 with the wrong body or a store-load error never revokes; refresh with an unverifiable token keeps the old token; clock forward-jump recovery; tier mapping for null, `team` and `pro` keys.

## Accepted trade-offs

- Up to 7 days of local Pro after cancel; `past_due` subscriptions keep Pro until Stripe cancels them.
- Installs activated before this ships stay grandfathered until the switch-on.
- Env-var and file-deletion bypasses remain while enforcement is off (listed above).
- One key can refresh from many machines; seat limits are a non-goal.
- `lastSeen` and the license file are user-editable (see Honest bypasses).
