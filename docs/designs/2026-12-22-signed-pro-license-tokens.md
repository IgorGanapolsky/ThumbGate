# Signed, expiring Pro license tokens

Status: revision 4, ready for review. Revision notes are at the end of the doc. Author: Claude, the "Elephant" (full project context). Reviewers are fresh "Goldfish" subagents. Date: 22 Dec 2026. Owner: Igor Ganapolsky (`IgorGanapolsky`).
Builds on the pricing work behind PR 6779 (Pro 14-day card trial, https://github.com/IgorGanapolsky/ThumbGate/pull/6779), whose draft is summarized in this doc; it does not need the draft to be read. Brief: [concepts_brief.md](reviews/2026-12-22-signed-pro-license-tokens/concepts_brief.md).

## Terms

- **Key store**: `loadKeyStore()` in `scripts/billing.js`, the hosted JSON store of API keys (`active`, `customerId`, `plan`, `installId`). Lives on the Railway service volume.
- **Hosted service**: the Railway app at thumbgate.ai running `src/api/server.js`.
- **Legacy key**: any string accepted by `isLegacyKeyFormat` in `scripts/license.js` (`tg_`, `tg_pro_`, or `name_<24+ hex>`). The key is a handle, not a proof.
- **Signed token**: compact EdDSA token from `issueLicense` (`scripts/entitlement.js`). `kid` is the signing-key id in the token header. `customerId` identifies the buyer. All times in tokens are Unix seconds.
- **Token-bound install**: a local install whose `~/.thumbgate/license.json` has ever received a signed token (marker `tokenBound: true`).
- **Refresh trigger**: new, independent of the npm auto-updater (see Local behavior).
- **Local Pro**: what a valid license unlocks locally today: unlimited rules and thumbs, recall and lesson search, the local Pro dashboard and DPO export.
- **Install-version metric**: `installVersions` in `GET /v1/metrics/real`.
- PR 6779 is the open (unmerged) Pro 14-day card trial in the ThumbGate repo. Entire is the PR review service whose trail 3020 holds the High finding "start trial, cancel, keep local Pro". This change ships independently of PR 6779: trial keys arrive through the same `provisionApiKey` path as any subscription key.
- **`credits_exhausted`**: `validateApiKey` returns this when a key's metered `remainingCredits` is 0 (credit-pack keys). It says nothing about a subscription, so it never revokes.
- **`~/.config/thumbgate/license.json`**: an existing, user-placed file for a signed token (step 3 of `verifyLicense`). The CLI never writes it. A valid signed token there grants Pro on any install, as the verifier already does today.

## Goals and non-goals

Goals: a Pro or trial buyer who activates with `thumbgate pro --activate` (the documented path, given by the checkout success page and the trial email) and then cancels loses local Pro within 7 days, unless they edit the files or keep a different legacy key in an env var (see Honest bypasses); no existing install changes behavior unless it is activated against a signing-enabled server; the private key never touches the repo.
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

The key store `active` flag is the single source of truth. A token is a short-lived signed copy: `tier`, `customerId`, `kid`, `iat`, `exp = iat + 604800` (7 days, `LICENSE_TOKEN_TTL_SECONDS`). Who gets a token: only keys with `entitlementKind === 'subscription'` (set by `provisionApiKey` for subscription checkouts) or a `plan` of `pro`, `team` or `enterprise`. Credit-pack and unknown-shape keys get 403 `not_a_subscription_key` (non-revoking). Tier: `team` or `enterprise` map to themselves, any other eligible key maps to `pro`; the issuer's self-verify requires a verified tier that is not `free`. We do not cap by trial end and add no webhook: trial end is not persisted on the key record today, and a stale cap would lock out a converting customer. Cancellation is `customer.subscription.deleted` today (existing `disableCustomerKeys` path). Stripe can also end a subscription without deleting it, so this change adds one small handler: `customer.subscription.updated` with status `canceled`, `unpaid`, `incomplete_expired` or `paused` calls the same `disableCustomerKeys`. `past_due` (still retrying) keeps the key, which is accepted. This is the only billing webhook change. The issuer refuses to emit a token without `exp`.

### Issuing

New `scripts/license-issuer.js`, `issueProToken(meta, {now, env, trustedKeys})`: reads `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` (PEM or base64 PEM) and `THUMBGATE_ENTITLEMENT_KID` (default `activeKid` from `config/entitlement-public-keys.json`), signs with `issueLicense`, self-verifies with `verifyLicense` against the shipped public keys, and returns `{token, exp}` or `null` when the key is unset, malformed, mismatched, or the token lacks `exp`. It never logs or returns key material.

New `POST /v1/license/refresh` in `src/api/server.js`. Bearer API key (longer than 128 characters is 400), body ignored. Statuses and what the client does with each:

| Status | Body | Meaning | Client |
| --- | --- | --- | --- |
| 200 | `{token, exp, tier}` | active subscription key | store token after local verify |
| 401 | `{error:'license_inactive'}` | record exists with `active:false` and a `disabledAt` or a cancelled-subscription entry | revoke (bound installs only) |
| 404 | `{error:'unknown_key'}` | key not in the store (owner and test keys, typos) | message only, never revoke |
| 403 | `{error:'not_a_subscription_key'}` | credit-pack or unknown-shape key | message only, never revoke |
| 402 | `{error:'credits_exhausted'}` | metered key with no credits | message only |
| 429 | `Retry-After` | limiter | retry at the next trigger |
| 503 | `license_signing_unavailable`, `license_store_unavailable`, or kill switch | server not ready | change nothing |

Because `loadKeyStore` swallows read errors and returns an empty store, `scripts/billing.js` gets a new `loadKeyStoreChecked()` returning `{store, healthy}` (healthy is false on a parse error or unreadable file; a missing file is healthy only until the first key has ever been written on this volume, tracked by a marker file). The route uses it: an unhealthy store returns 503, never 404 or 401. Unknown key (404) is deliberately distinct from disabled (401), so a data-loss event cannot revoke the fleet. Keys are `tg_` plus 32 hex, so the distinction leaks nothing guessable.

Abuse limiter: the client IP is the last `X-Forwarded-For` element (appended by Railway's edge, which a client cannot forge), falling back to the socket address; the first deploy confirms this with a test request. Limits: 120 requests per minute per IP and 10 per minute per SHA-256 of the key (the hash is stored, never the key), in a size-capped in-memory table (10,000 entries, oldest evicted). It is an abuse guard only: it runs before the store read, a flood can at worst delay refreshes, and the refresh window (days 4 to 7) tolerates days of failures. Kill switch: `THUMBGATE_LICENSE_REFRESH=off` on the server returns 503 without touching keys. Counters (status counts, bound installs) are aggregate integers with no key, email or customer id.

### Local behavior

All writers of `~/.thumbgate/license.json` (`saveLicense` in `scripts/pro-local-dashboard.js`, which serves the local Pro dashboard, `activateLicense` in `scripts/license.js`, and the refresh code) go through one helper `writeLicenseFile(path, patch)` in `scripts/license-file.js`. It takes the directory-lock pattern of `withKeyStoreLock` (a lock file next to the target), merges onto the existing file, writes a temp file in the same directory and renames it, mode 0600 (not enforced on Windows; the token is a bearer credential for up to 7 days). Re-activating the same key never drops an existing token or marker.

File fields: `key`, `token`, `tokenExp`, `tokenBound`, `bindPending`, `revoked`, `lastTry` (Unix seconds of the last refresh attempt), `savedAt`, `version`.

Install states and transitions:

| State | How reached | Pro when | Transitions |
| --- | --- | --- | --- |
| unbound | today's installs, or any file without markers | legacy key accepted as today | `--activate` with 200 goes to bound; with a network failure goes to bindPending |
| bindPending | `--activate` could not reach the server (offline, 429, 503) | legacy key accepted as today | refresh trigger retries; 200 goes to bound |
| bound | refresh 200 | a verified, unexpired token with `exp` and `exp - iat <= 691200` | 401 goes to revoked; 200 renews |
| revoked | 401 `license_inactive` for a bound file | never, even with an unexpired token | `--activate <new key>` or a later 200 goes to bound |

- `--activate` and `--refresh` are the only ways a file leaves unbound. Existing installs are never touched by the refresh trigger and are never revoked: a 404, 403, 402 or 401 for an unbound or bindPending file only prints a message ("this key is not an active subscription key on the server") and changes nothing, so owner and test keys keep working, and `--activate` of such a key does not set `bindPending`.
- **Refresh trigger** (bound and bindPending files only; independent of `THUMBGATE_NO_AUTO_UPDATE` and the npm updater; skipped when `CI=true`): the session-start hook and `gate-check` already read the license file. When the token has under 4 days left (refresh from day 4 of 7 onward) or the file is bindPending, and `lastTry` is older than 6 hours, they start a detached child `thumbgate pro --refresh --quiet` and carry on without waiting. The hook path adds one timestamp comparison and no network or lock work.
- **200** stores the token only after it verifies locally against the shipped keys (a token with an unknown `kid` or bad signature never replaces a working one, so rotation cannot strand an up-to-date client), sets `tokenBound`, and clears `bindPending` and `revoked`.
- **401** counts only when the body is exactly `{error:'license_inactive'}`, the request went to `https://thumbgate.ai` (the refresh call uses this fixed host and ignores `THUMBGATE_API_URL`; `THUMBGATE_LICENSE_API_URL` may override it for testing, and then a 401 never revokes), and only for a bound file. Any other status or network error changes nothing.
- **Verification (`verifyLicense` in `scripts/license.js`)** keeps its order: (1) env `THUMBGATE_LICENSE`, (2) other ThumbGate env keys, (3) `~/.config/thumbgate/license.json` signed token, (4) `~/.thumbgate/license.json`. Changes: step 4 follows the state table (bound or revoked files never use the legacy fallback); in step 2 a legacy env key equal to the `key` of a bound or revoked file follows that file's verdict instead of being accepted by shape. Everything else is as today, including step 3, which accepts any validly signed token regardless of `exp` (as `entitlement.verifyLicense` does today); the switch-on plan tightens that. Verification never throws and never blocks on file errors: errors mean today's behavior for unbound files and not Pro for bound ones.
- **Expiry warning**: `thumbgate pro` and the status line show "Pro license refreshes by <date>" when under 2 days remain. Timeline: day 0 issue, day 4 refresh starts, day 5 warning starts, day 7 expiry.
- **Resubscribe**: a new subscription creates a new key (`provisionApiKey`; the old key stays disabled), delivered by the trial or receipt email and the success page. The buyer runs `thumbgate pro --activate <new key>`, which replaces the key on a revoked file and goes to bound.

Honest bypasses and gaps: a legacy key in an env var that differs from the activated key still counts while enforcement is off; a user can delete the `tokenBound` marker or the file, or set the system clock back (there is no clock file, which keeps the hook path free of writes); an install that never reaches the server stays on its legacy key; tokens are not bound to an install, so a leaked token works on another machine for up to 7 days (seat limits are a non-goal). Fail-closed applies only to bound installs.

### Key custody and rotation

First step, owner only: generate a new Ed25519 pair offline (the private half behind the shipped `tgk_fd49d8ab2055` has unknown custody and is not reused), put the private half in Railway as `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` with its id in `THUMBGATE_ENTITLEMENT_KID`, and ship the new public key in `config/entitlement-public-keys.json` one release before the server signs with it. Before removing `tgk_fd49d8ab2055`, audit what was ever signed under it, including any token without `exp`. The repo and tests never contain a private key; tests generate a throwaway pair.

Rotation: add the new public key, release, wait until the install-version metric shows at least 90% of active installs on that release (the owner decides), then switch the server. A client stores a refreshed token only after it verifies locally, so an up-to-date client is never stranded; an outdated client keeps its working token until `exp`, then needs a CLI update plus `thumbgate pro --refresh`. Compromise: only removing a public key from the shipped keyset bounds it (a forged token chooses its own `exp`, and outdated installs trust the old key until they update). Forging gains nothing while legacy keys work, so this matters once enforcement is on, which is why the switch-on plan first adds `exp` and `exp - iat` checks to `entitlement.verifyLicense` and step 3. A denylist is a non-goal.

### Offline use

A laptop offline up to 7 days keeps Pro. Past that, a bound install is non-Pro until a refresh succeeds; the trigger fires at the next session start while online, so a returning user is usually back within one session start.

### Enforcement switch-on plan (not part of this change)

`THUMBGATE_ENFORCE_ENTITLEMENTS` stays off. For owner approval later: (1) signing key set and `/v1/license/refresh` verified live with a real trial; (2) add `exp` required and `exp - iat <= 691200` checks to `entitlement.verifyLicense` and `requireEntitlement`; (3) a release that warns when a legacy key has no token; (4) read the install-version metric and the count of legacy-only Pro installs; (5) flip the default in a separate PR. The 7-day local reverse trial (`isInTrialPeriod` in `scripts/rate-limiter.js`, by install age) is untouched.

## Success metrics and rollout

Server counters (aggregate integers, no keys or customer ids): refresh status counts, bound installs, `revoked` transitions. Success thresholds: cancel-to-local-loss latency at most 7 days in a staged test (trial, cancel, observe), zero 401s for keys that are active in the store during the first week, zero behavior change for unbound installs (test suite), refresh p95 under 300 ms server side, 429 under 1% of requests. Rollback of issued tokens: set the kill switch (clients keep tokens to `exp`) and, if needed, rotate the key; tokens last at most 7 days. Rollout: ship the code with signing unconfigured (route returns 503, clients change nothing); the owner sets the Railway key; verify with a real trial; `THUMBGATE_LICENSE_REFRESH=off` is the kill switch. A bound install stays bound after a kill switch, but fails closed only after its token expires. Load is a few requests per install per week plus one signature each.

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
- `scripts/billing.js` (`loadKeyStoreChecked`, `getKeyMetaForRefresh`, and a `customer.subscription.updated` handler for ended statuses)
- `src/api/server.js` (route and limiter)
- `scripts/license.js` (bound-install verification, clock rule, `activateLicense` uses the helper)
- `scripts/pro-local-dashboard.js` (`saveLicense` uses the helper)
- `bin/cli.js` (`pro --activate` refresh, `pro --refresh`, expiry warning)
- `scripts/gate-check-core.js` and the session-start hook script (refresh trigger: timestamp check plus detached child)
- `tests/license-issuer.test.js`, `tests/license-token-bound.test.js` (new)
- `.changeset/signed-pro-license-tokens.md`

## Detailed Implementation Plan

1. `license-issuer.js` as above, plus `loadPrivateKey(env)`.
2. `license-file.js`: read-merge-write with temp file and `fs.renameSync`; a missing or torn file is treated as empty.
3. `billing.js`: `loadKeyStoreChecked()`; `getKeyMetaForRefresh(apiKey)` returns `{status:'active'|'inactive'|'unknown'|'credits_exhausted'|'not_subscription'|'store_unhealthy', tier, customerId}`; the `customer.subscription.updated` case.
4. `server.js`: limiter helper, route, constant 401.
5. `license.js`: state table in step 4, env-key rule in step 2.
6. CLI and update slot as above.
7. Tests (throwaway Ed25519 pair): issue/verify round trip; wrong key returns null; no-`exp` refused; refresh 200 for an active key; 401 after `disableCustomerKeys` and the file ends `revoked` with the key kept; 402 for credits_exhausted leaves the token; expired token with legacy key on a bound file is not Pro; unbound legacy file still Pro (default unchanged); re-activation keeps the token; offline activation then later bind;  bad-signature token on unbound and bound files; torn file; enforcement on rejects legacy; no private key gives 503 and no token; 429 on the limiter; 401 on an unbound install changes nothing; 401 with the wrong body or a store-load error never revokes; refresh with an unverifiable token keeps the old token; tier mapping for null, `team` and `pro` keys; credit-pack key gets 403; resubscribe with a new key on a revoked file; env key equal to the bound file's key follows the file; refresh trigger runs with auto-update opted out and not in CI; subscription.updated with `unpaid` disables the key; unhealthy store gives 503.

## Accepted trade-offs

- Up to 7 days of local Pro after cancel; `past_due` subscriptions keep Pro until Stripe ends them.
- Installs activated before this ships stay grandfathered until the switch-on.
- Env-var and file-deletion bypasses remain while enforcement is off (listed above).
- One key can refresh from many machines; seat limits are a non-goal.
- The license file is user-editable and there is no clock-rollback defense (see Honest bypasses).

## Revision notes

Rev 2: a 401 no longer deletes the token and restores legacy Pro; a bound install stays bound. Rev 3: a 401 never revokes an unbound install. Rev 4: the refresh trigger no longer rides the npm updater; distinct 404/401/403/503 statuses and a store-health check; credit-pack keys get no token; ended-subscription statuses disable keys; clock file dropped; resubscribe flow, env-key rule and limiter source specified.
