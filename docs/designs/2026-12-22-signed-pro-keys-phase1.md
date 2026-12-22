# Signed Pro keys, phase 1: new subscription keys need a signed token

Status: new design (replaces the withdrawn `2026-12-22-signed-pro-license-tokens.md`, which was never stamped). Author: Claude, the "Elephant" (the session with full project context). Reviewers are fresh "Goldfish" subagents. Date: 22 Dec 2026. Owner: Igor Ganapolsky (GitHub `IgorGanapolsky`).
Brief: [concepts_brief.md](reviews/2026-12-22-signed-pro-keys-phase1/concepts_brief.md). Motivated by the Entire High finding on PR 6779 (https://github.com/IgorGanapolsky/ThumbGate/pull/6779, the open Pro 14-day card trial): a buyer can start the trial, cancel, and keep local Pro.

## Overview

Locally, `scripts/license.js` accepts any `tg_...` string as Pro while `THUMBGATE_ENFORCE_ENTITLEMENTS` is off (the default). The signed Ed25519 token verifier already ships (`scripts/entitlement.js`, public key in `config/entitlement-public-keys.json`), but the server never issues tokens. This phase makes **newly issued subscription keys** (trial keys included) carry a marker in the key string itself, `tgs_` instead of `tg_`. A `tgs_` key is never Pro by shape: it counts only while a valid, unexpired signed token exists, and the server refuses to renew the token once the subscription's key is disabled. Every key issued before this release keeps today's behavior, and enforcement stays off. The enforcement switch-on and other hardening are phase 2.

## Problem

1. Hosted features end on cancel because `customer.subscription.deleted` flips the key's `active` flag in the key store (`disableCustomerKeys`). Local Pro does not ask the server, so a cancelled trial or subscription keeps local Pro forever (local Pro = unlimited rules and thumbs, recall, lesson search, local Pro dashboard).
2. A shape-only local check cannot tell a live key from a cancelled one, and nothing issues the signed tokens that could.
3. Flipping `THUMBGATE_ENFORCE_ENTITLEMENTS` on for everyone would break every legacy key and there is no way yet to obtain a token.
4. The first draft of this work (revision 4, withdrawn) tracked per-install states (bound, revoked) and changed Stripe webhook handling; four review rounds showed that was too large and risky. This design needs no client state machine: the key string is the marker and token expiry is the only revocation.

## Goals and non-goals

Goals:
- A buyer who pays through Stripe after this release, uses the key they were given, then cancels, loses local Pro within 7 days.
- No existing install changes behavior: keys without the `tgs_` marker are judged exactly as today.
- Nothing changes in production until the owner sets the signing key on the server (until then new keys are still `tg_`).
- The private signing key is never in the repo.

Non-goals (phase 2 or never): flipping enforcement; a bound/revoked client state machine; a `customer.subscription.updated` handler (unpaid/paused are recoverable and need a re-enable path); seat limits; clock-rollback defense; closing the `exp`-less token acceptance in `verifyLicense` steps 1 and 3 (needs enforcement first); a denylist.

What the marker does and does not stop. It stops the honest path in the Entire finding: a cancelled buyer keeps using the key they were given. It does not stop a user who types any made-up `tg_...` string (today's hole, closed only by enforcement), who edits the source (this check runs in an MIT, client-side package, see the header of `scripts/entitlement.js`), or who copies a live 7-day token to another machine. Changing `tgs_` to `tg_` in a purchased key does not help the user get a token (the server looks keys up by exact string), but it also gains nothing the made-up string did not already give.

## Terms

- **Key store**: `loadKeyStore()` in `scripts/billing.js`, the hosted JSON store of API keys on the Railway volume. **Hosted service**: the Railway app (thumbgate.ai) running `src/api/server.js`.
- **Signed token**: compact EdDSA token from `issueLicense` (`scripts/entitlement.js`): claims `tier`, `customerId`, `kid` (signing-key id), `iat`, `exp`, all times Unix seconds.
- **Marker key**: a key matching `^tgs_[a-f0-9]{32}$`. **Legacy key**: anything `isLegacyKeyFormat` accepts today (`tg_`, `tg_pro_`, `name_<24+ hex>`).
- **Signing configured**: the server has `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` (PEM or base64 PEM) and `THUMBGATE_ENTITLEMENT_KID` set and a token signed with them verifies against the shipped public keys.
- **Token TTL**: 604800 seconds (7 days), constant `LICENSE_TOKEN_TTL_SECONDS` exported from `scripts/license-issuer.js` and mirrored as `MAX_TOKEN_LIFETIME_SECONDS = 691200` (TTL plus one day of slack) in `scripts/license.js`.

## Plan

### Server: issuing marker keys

- `provisionApiKey` (`scripts/billing.js`) generates `tgs_` plus 32 hex instead of `tg_` plus 32 hex when `opts.entitlementKind === 'subscription'` AND signing is configured. Otherwise it generates `tg_` as today. This ordering makes deployment safe: until the owner sets the key, nothing changes.
- `rotateApiKey` gives the new key the same prefix as the old key.
- Credit packs, GitHub Marketplace keys and everything else stay `tg_`. Existing keys are never renamed.
- Hosted auth is unchanged: `validateApiKey` and bearer extraction look keys up by exact string, and a search of `src` and `scripts` shows no code that requires the `tg_` prefix except the `tg_op_`, `tg_creator_`, `tg_ent_`, `tg_pro_` special cases, none of which match `tgs_`.

### Server: `POST /v1/license/refresh`

New route in `src/api/server.js`. `Authorization: Bearer <key>`, body ignored, `Cache-Control: no-store`. Keys longer than 128 characters get 400. Evaluation order and results:

| Order | Condition | Status and body |
| --- | --- | --- |
| 1 | per-IP limiter exceeded | 429 `Retry-After: 60` |
| 2 | kill switch `THUMBGATE_LICENSE_REFRESH=off`, signing not configured, or key store unreadable (`keyStoreReadable()` false) | 503 `{error:'license_unavailable'}` |
| 3 | key not in the store | 404 `{error:'unknown_key'}` |
| 4 | key is not a marker key | 403 `{error:'not_a_marker_key'}` (legacy keys never get tokens) |
| 5 | record `active:false` and the same `customerId` has another active key | 409 `{error:'key_rotated'}` |
| 6 | record `active:false` | 401 `{error:'license_inactive'}` |
| 7 | `remainingCredits` is 0 | 402 `{error:'credits_exhausted'}` |
| 8 | otherwise | 200 `{token, exp, tier}` |

Token claims: `tier` is `team` or `enterprise` when the record's lowercased `plan` or `tier` says so, else `pro`; `customerId` from the record; `exp = iat + 604800`. The issuer (`scripts/license-issuer.js`, `issueProToken({tier, customerId}, {now, env})`) refuses to emit a token without `exp`, self-verifies the token against the shipped public keys, requires the verified tier to be not `free`, and returns `{token, exp}` or `null`; it never logs or returns key material.

Limiter: the client IP is the last `X-Forwarded-For` element (Railway's edge appends the real peer, which the client cannot forge; the existing code at `src/api/server.js` line 8189 uses the first element for a different, non-security purpose), falling back to the socket address when the header is absent. 120 requests per minute per IP, in a size-capped in-memory table (10,000 entries, oldest evicted, resets on deploy). It is an abuse guard that runs before any store read; a flood can only delay refreshes, and the refresh window (days 4 to 7 of each token) tolerates days of failure. The first deploy confirms the header behavior with one test request before relying on it. Counters (status counts) are aggregate integers exposed with the existing `/v1/metrics/real` data, with no key, email or customer id.

### Client: verification (`scripts/license.js`)

- `isMarkerKey(key)` is `^tgs_[a-f0-9]{32}$`. `isLegacyKeyFormat` returns false for marker keys (their shape matches the `name_<hex>` pattern today, so this explicit exclusion is required).
- `isValidKey(key)` (used by activation) stays true for marker keys, so a buyer can activate; `verifyLicense` is what decides Pro.
- Order of `verifyLicense` is unchanged: (1) env `THUMBGATE_LICENSE`, (2) other ThumbGate env keys, (3) `~/.config/thumbgate/license.json`, (4) `~/.thumbgate/license.json`. Changes:
  - Step 2 and step 4 never accept a marker key by shape.
  - Step 4 reads the file's `token` field first (a signed candidate), then the existing `key`/`license` fields. A `token` counts only when it verifies, has `exp`, and `exp - iat <= MAX_TOKEN_LIFETIME_SECONDS`, and when the file's `tokenFor` equals the first 16 hex characters of the SHA-256 of the file's current `key` (so a token never outlives a key swap).
  - For a file or env key that is a marker key with no counted token: not Pro. Everything else behaves as today.
- All Pro decisions that read the license go through `isProLicensed` or `verifyLicense`, with one required change: `isPaidPro` in `scripts/rate-limiter.js` returns true for any `THUMBGATE_API_KEY` today (the normal MCP and hook wiring). New rule: if `THUMBGATE_API_KEY` is a marker key, defer to `isProLicensed()`; otherwise unchanged. `scripts/statusline-meta.js` needs no change (it calls `isProLicensed`; the `tg_pro_` prefix rule does not match `tgs_`). `resolveProKey`/`validateProKey` in `scripts/pro-local-dashboard.js` validate the key against the hosted API (`/v1/billing/usage`), which already ends on cancel, so the local dashboard is covered by the server. `scripts/entitlement.js` `resolveLicenseToken` and `requireEntitlement` already verify signed tokens and only matter once enforcement is on.
- Early warning: when enforcement is off, `thumbgate pro` prints one line for a legacy key ("this key is accepted by shape and will stop counting as Pro when enforcement is enabled") so the owner can see what a later switch-on would affect. No other output changes.

### Client: getting and renewing a token

- All writers of `~/.thumbgate/license.json` (`saveLicense` in `scripts/pro-local-dashboard.js`, `activateLicense` in `scripts/license.js`, the refresh code) call one helper `writeLicenseFile(patch)` in `scripts/license-file.js`: takes a lock file in the same directory (the pattern of `withKeyStoreLock`), merges onto the existing JSON (keeping `activatedAt`, `savedAt`, `version` and unknown fields), writes a temp file and renames it, mode 0600 (not enforced on Windows). Setting a different `key` drops `token`, `tokenExp` and `tokenFor`.
- `thumbgate pro --activate <key>` (or `--key=`) saves the key and, for a marker key, immediately calls refresh once with a 5-second timeout. Failure only prints a message ("will retry at your next session start"); the key is saved either way. `thumbgate pro --refresh [--quiet]` does the same on demand using the key from `THUMBGATE_API_KEY` or the file. A 200 stores `token`, `tokenExp`, `tokenFor` only after the token verifies locally. Any other status or error changes nothing and prints a short message (401: "subscription inactive", 409: "this key was rotated, activate your new key"). Refresh calls always go to `https://thumbgate.ai` and ignore `THUMBGATE_API_URL`; `THUMBGATE_LICENSE_API_URL` may override for tests. `--refresh` is added to the `pro` usage text.
- Renewal trigger: new `maybeSpawnLicenseRefresh()` in `bin/cli.js`, called from `sessionStart()` next to `maybeSpawnTeamPull()` and built the same way (detached, `stdio: 'ignore'`, unref). It does nothing unless the effective key (env `THUMBGATE_API_KEY` or the file's `key`) is a marker key, `CI` is unset, and either there is no counted token or the token has under 345600 seconds (4 days) left. The parent first claims the attempt by writing `lastTry` (via `writeLicenseFile`, under the lock) only when the previous `lastTry` is older than 21600 seconds (6 hours); if the claim fails it does not spawn. The hook hot path (`gate-check`) is untouched.
- Timeline of one token: day 0 issue; day 4 renewal attempts begin at each session start (at most every 6 hours); day 5 `thumbgate pro` and the status line show "Pro license renews by <date>" when under 2 days remain; day 7 expiry, Pro ends if no renewal succeeded. A laptop offline for under 7 days keeps Pro; after that it returns to Pro at the first online session start. CI runners and air-gapped machines using a marker key do not renew; they can set `THUMBGATE_LICENSE` to a token from `thumbgate pro --refresh` run elsewhere (7-day limit stated in the CLI help).

### Key custody and rotation

Owner-only first step: generate a new Ed25519 pair offline (custody of the private half behind the shipped `tgk_fd49d8ab2055` is unknown, so it is not used for signing), ship the new public key in `config/entitlement-public-keys.json` in a release, wait until at least 90% of active installs (`installVersions` in `GET /v1/metrics/real`) run that release (the owner decides), then set `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` and `THUMBGATE_ENTITLEMENT_KID` in Railway. Setting them is the only production switch: new subscription keys become `tgs_` from that moment. Later rotation repeats the same steps; a client stores a refreshed token only after it verifies locally against its shipped keys, so a mismatch never overwrites a working token. Compromise response: remove the leaked public key in a release and rotate; an outdated install keeps trusting a removed key until it updates, and a forged token chooses its own `exp`, so this is bounded only after enforcement (phase 2). Tests generate a throwaway pair at run time; no key material is ever committed.

### Rollout and rollback

1. Merge with signing unconfigured: no behavior change (verified by the test that `provisionApiKey` still returns `tg_` and the route returns 503).
2. Owner sets the Railway variables (a short redeploy); the first real trial after that yields a `tgs_` key. Verification: one staged trial through Stripe test mode, activate, cancel, observe refresh 401 and Pro ending when the token expires (use a short TTL override `THUMBGATE_LICENSE_TTL_SECONDS` honored only when the server runs with `NODE_ENV=test` or the variable `THUMBGATE_LICENSE_TTL_TEST=1`).
3. Rollback: unset the variables (new keys revert to `tg_`; refresh returns 503; existing tokens work to `exp`; existing `tgs_` keys keep Pro to `exp` and then lose it until the owner restores signing, so rollback should be quick or those buyers get a manual token). `THUMBGATE_LICENSE_REFRESH=off` is the faster kill switch with the same consequence.
4. Success thresholds, first week after enabling: zero 401s for keys active in the store; 429 under 1% of requests; refresh p95 under 300 ms server side; legacy install behavior unchanged (test suite).

### Honest gaps

- Up to 7 days of local Pro after a cancel; a subscription that is only `past_due` keeps its key until Stripe ends it.
- Keys issued before this release and any made-up `tg_` string keep local Pro; only enforcement (phase 2) changes that.
- A rotated key, an expired token on an offline or CI machine, and a restored-from-snapshot key store (the 7-day expiry then acts as revocation for keys missing from the restored store) all end local Pro after at most 7 days. The key store should be backed up off the volume (owner task, tracked separately).
- A token is a bearer credential for 7 days and carries the Stripe `customerId` (an identifier, not a secret).

## Alternatives

- **Bound/revoked client state machine with an unbound grandfather path** (revision 4, withdrawn after four review rounds): needed a hot-path trigger, a webhook change and many edge-case transitions. The key-prefix marker gives the same result for new keys with no client state.
- **Enforce entitlements by default now:** breaks every legacy key and gives them no way to get a token.
- **Issue tokens only at checkout and `invoice.paid`:** needs Stripe period tracking and a way to deliver renewed tokens. Pull-based refresh reuses the key store's `active` flag.
- **Server-side gating of paid local features:** the only real wall, but local features run in the user's process; hosted features already follow the key store.
- **Per-check online validation:** adds network latency to every hook and breaks offline use; a 7-day token is the cached grace period.
- **Trial-end cap on tokens:** trial end is not stored on the key record and a stale cap would cut off converting customers.

## Files

- `docs/designs/2026-12-22-signed-pro-keys-phase1.md` (this doc) and `docs/designs/reviews/2026-12-22-signed-pro-keys-phase1/`
- `scripts/license-issuer.js` (new): `issueProToken`, `LICENSE_TOKEN_TTL_SECONDS`, `isSigningConfigured(env)`.
- `scripts/license-file.js` (new): `writeLicenseFile`, `tokenForKey`.
- `scripts/billing.js`: `tgs_` prefix in `provisionApiKey` and `rotateApiKey`; `getRefreshDecision(key)` (the table above, order 3 to 7).
- `src/api/server.js`: `POST /v1/license/refresh`, limiter, counters.
- `scripts/license.js`: marker key rules, step 4 token reading, `MAX_TOKEN_LIFETIME_SECONDS`.
- `scripts/rate-limiter.js`: `isPaidPro` marker-key branch.
- `scripts/pro-local-dashboard.js`: `saveLicense` uses `writeLicenseFile`.
- `scripts/entitlement.js`: reject `tgs_` strings in the legacy-prefix check of `verifyLicense` (no behavior change for real tokens).
- `bin/cli.js`: `pro --activate` refresh call, `pro --refresh`, `maybeSpawnLicenseRefresh()` in `sessionStart()`, usage text, expiry line.
- `scripts/statusline-meta.js`: expiry line only (verification untouched).
- `tests/license-issuer.test.js`, `tests/license-marker-keys.test.js`, `tests/license-refresh-route.test.js` (new)
- `.changeset/signed-pro-keys-phase1.md`

## Detailed Implementation Plan

Three commits in one PR (under 1,000 changed lines), each leaving the build green:

1. **Issuer and file helper.** `license-issuer.js`, `license-file.js`, their unit tests (throwaway Ed25519 pair; no-`exp` refused; wrong or missing key returns null; self-verify rejects a token whose `kid` is not in the keyset; merge keeps `activatedAt`; key swap drops token; torn file treated as empty).
2. **Server.** `billing.js` prefix and `getRefreshDecision`; route and limiter; `tests/license-refresh-route.test.js` covering every row of the table (including 409 after `rotateApiKey`, 401 after `disableCustomerKeys`, 402, 403 for a `tg_` key, 404, 503 when signing is unconfigured or the store file is corrupt, 429), `provisionApiKey` returns `tg_` when signing is unconfigured and `tgs_` when configured, only for `entitlementKind === 'subscription'`, and `rotateApiKey` keeps the prefix.
3. **Client.** `license.js`, `rate-limiter.js`, `entitlement.js`, `pro-local-dashboard.js`, `cli.js`, `statusline-meta.js`; `tests/license-marker-keys.test.js`: marker key without token is not Pro (file, env `THUMBGATE_API_KEY`, and via `isPaidPro`); with a valid token it is; expired token is not; token with `exp - iat` over the ceiling is not; token for another key (`tokenFor` mismatch) is not; legacy `tg_` key unchanged (file and env); enforcement on still rejects legacy; refresh against a stub server stores a token only after local verify; 401, 409 and network failure change nothing; `maybeSpawnLicenseRefresh` spawns once per 6 hours, not in CI, not for legacy keys, and not when the token has more than 4 days left; the existing `tests/license.test.js` and `tests/entitlement.test.js` pass unchanged.

## Accepted trade-offs

- Phase 1 closes the cancelled-buyer path only for new keys and only while enforcement is off; the existing hole for legacy and made-up keys is closed in phase 2.
- Up to 7 days of local Pro after cancel.
- The 120 per minute per IP limit can hit shared NAT; it is an abuse guard and clients retry at most every 6 hours.
