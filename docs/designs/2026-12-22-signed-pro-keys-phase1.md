# Signed Pro keys, phase 1: new subscription keys need a signed token

Status: revision 2 of a new design (it replaces a withdrawn, never-stamped token design that tracked per-install states). Author: Claude, the "Elephant" (the session with full project context). Reviewers are "Goldfish": fresh subagents with no conversation history. Date: 22 Dec 2026. Owner: Igor Ganapolsky (GitHub `IgorGanapolsky`).
Brief: [concepts_brief.md](reviews/2026-12-22-signed-pro-keys-phase1/concepts_brief.md). Motivated by the Entire review High finding on PR 6779 (https://github.com/IgorGanapolsky/ThumbGate/pull/6779, the open Pro 14-day card trial): a buyer can start the trial, cancel, and keep local Pro.

## Overview

Locally, `scripts/license.js` accepts any `tg_...` string as Pro while enforcement is off (enforcement is the env flag `THUMBGATE_ENFORCE_ENTITLEMENTS`, read by the local client in `scripts/entitlement.js`; when set it makes the client require a validly signed token for paid features and reject shape-only keys; it is off by default). The signed Ed25519 token verifier already ships (`scripts/entitlement.js`, public key in `config/entitlement-public-keys.json`), but the server never issues tokens.

This phase makes **newly issued subscription keys** (trial keys included) carry a marker in the key string: `tg_s_` plus 32 hex instead of `tg_` plus 32 hex. A marker key is never Pro by shape. It counts only while a valid, unexpired signed token exists for it, and the server refuses to renew the token once the key is disabled. Every key issued before this release keeps today's behavior and enforcement stays off. The marker keeps the `tg_` prefix so a client that predates this change still accepts the key at activation (it just treats it as an ordinary key, as today).

Phase 2 (not in this design): the enforcement switch-on, closing the `exp`-less token acceptance, `customer.subscription.updated` handling with a re-enable path, and any seat limits.

## Problem

1. Hosted features end on cancel because `customer.subscription.deleted` flips the key's `active` flag in the key store (`disableCustomerKeys`). Local Pro does not ask the server, so a cancelled trial or subscription keeps local Pro forever. Local Pro means unlimited rules and thumbs, recall and lesson search, and the local Pro dashboard with DPO export.
2. A shape-only local check cannot tell a live key from a cancelled one, and nothing issues the signed tokens that could.
3. Turning enforcement on for everyone would break every legacy key and gives them no way to obtain a token.
4. Local Pro is decided in several places, not one (details under Client verification): `isPaidPro` returns true for any `THUMBGATE_API_KEY`; the local dashboard launchers check only that a key is non-empty; the upsell exemption treats any `THUMBGATE_API_KEY` as paid. A fix in one function would leave the others open.

## Goals and non-goals

Goal (honest path only): a buyer who pays through Stripe after this release, uses the key they were given, then cancels, loses local Pro within 7 days (up to 7 days after their last successful renewal). Legacy installs behave exactly as today. Nothing changes in production until the owner sets the signing key on the server.

What this does not do, stated plainly: it does not stop a user who types a made-up `tg_...` string or sets `THUMBGATE_API_KEY` to anything on a client without the change (today's hole, closed only by phase 2 enforcement), a user who edits the source or the license file (the check runs client-side in an MIT package, see the header of `scripts/entitlement.js`), a user who copies a live 7-day token to another machine, or a customer who already holds an active legacy key (see Issuing). Until phase 2 it delivers nothing against a deliberate adversary; it closes the case in the Entire finding, a buyer who just cancels.

Non-goals: flipping enforcement; a client-side bound or revoked state machine; a `customer.subscription.updated` handler; seat limits; clock-rollback defense; changing the shipped public keyset in this PR (that is an owner-gated follow-up, see Key custody).

## Terms

- **Key store**: `loadKeyStore()` in `scripts/billing.js`, the hosted JSON store of API keys on the Railway volume. **Hosted service**: the Railway app (thumbgate.ai) running `src/api/server.js`.
- **Signed token**: compact EdDSA token from `issueLicense` (`scripts/entitlement.js`): claims `tier`, `customerId`, `kid` (signing-key id), `iat`, `exp`, all Unix seconds. Verified offline by `verifyLicense` in `scripts/entitlement.js` against the public keys in `config/entitlement-public-keys.json`.
- **Marker key**: matches `^tg_s_[a-f0-9]{32}$`. **Legacy key**: any string `isLegacyKeyFormat` accepts today (`tg_`, `tg_pro_`, or `<4 to 16 letters>_<24 or more hex>`).
- **Effective key**: the key a client uses for Pro: `THUMBGATE_API_KEY` if set, else `THUMBGATE_PRO_KEY`, else the `key` field of `~/.thumbgate/license.json`.
- **Signing configured**: the server has `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` (PEM or base64 PEM) and `THUMBGATE_ENTITLEMENT_KID`, and a probe token signed with them verifies against the shipped public keys. The probe result is cached for 60 seconds.
- **Token TTL** is 604800 seconds (7 days), constant `LICENSE_TOKEN_TTL_SECONDS` in `scripts/license-issuer.js`. **Token ceiling** `MAX_TOKEN_LIFETIME_SECONDS = 691200` (TTL plus one day) in `scripts/license.js`. **Renewal window**: under 345600 seconds (4 days) of token life left. **Attempt gap**: 21600 seconds (6 hours).

## Plan

### Server: issuing marker keys

- `provisionApiKey` (`scripts/billing.js`) generates `tg_s_` plus 32 hex when `opts.entitlementKind === 'subscription'` and signing is configured. Otherwise it generates `tg_` as today. `resolveCheckoutProvisioningGrant` returns `kind: 'subscription'` for every Stripe subscription-mode checkout, including the 14-day trial; all `provisionApiKey` call sites that handle those checkouts already pass `entitlementKind: provisioningGrant.kind`. Credit packs, GitHub Marketplace and other sources stay `tg_`.
- Reuse path: `provisionApiKey` returns an existing active key for the customer. New rule: when signing is configured, the grant is `subscription` and the reused key is not a marker key, `provisionApiKey` creates a new marker key for the customer and returns it as `key` (the old key is left active so credit-pack holders are not cut off). The fulfilment email and success page show the returned key. A customer who keeps using their old key keeps shape-based Pro; stated under Goals.
- `rotateApiKey` gives the new key the same prefix as the old key.
- Sequencing requirement for PR 6779: the 14-day trial must not be enabled in production before signing is configured (or its trial keys would be plain `tg_` keys and keep Pro after cancel). That PR should check `isSigningConfigured(env)` before offering the trial; this is communicated to its owner and is not part of this PR's code.
- Hosted auth is unchanged: `validateApiKey` and bearer extraction look keys up by exact string. No code requires the `tg_` prefix except the `tg_op_`, `tg_creator_`, `tg_ent_` and `tg_pro_` special cases, none of which match `tg_s_`.

### Server: `POST /v1/license/refresh`

New route in `src/api/server.js`. `Authorization: Bearer <key>`, body ignored, `Cache-Control: no-store`. No I/O happens before the shape check. Evaluation order and results:

| Order | Condition | Status and body |
| --- | --- | --- |
| 1 | per-IP limiter (120 per minute) or global limiter (600 per minute) exceeded | 429, `Retry-After: 60` |
| 2 | bearer missing, longer than 128 characters, or not a marker key by shape | 403 `{error:'not_a_marker_key'}` (same answer for legacy and garbage, no store read) |
| 3 | kill switch `THUMBGATE_LICENSE_REFRESH=off`, signing not configured, key store file missing, unreadable or not a valid store | 503 `{error:'license_unavailable'}` |
| 4 | key not in the store | 404 `{error:'unknown_key'}` |
| 5 | record `active:false` and the same `customerId` has another active key | 409 `{error:'key_rotated'}` |
| 6 | record `active:false` | 401 `{error:'license_inactive'}` |
| 7 | record `plan`/`tier` (lowercased, exact match) is `free`, or neither a known tier nor absent | 403 `{error:'not_paid'}` |
| 8 | `remainingCredits` is 0 | 402 `{error:'credits_exhausted'}` |
| 9 | otherwise | 200 `{token, exp, tier}` |

The store is read once per request through a new `loadKeyStoreChecked()` in `scripts/billing.js` returning `{store, healthy}`: healthy is false when the file is missing, cannot be read, or does not parse to an object with a `keys` object. A missing file is unhealthy on purpose: marker keys exist only after signing is enabled, so an absent store means a volume problem and answering 404 would end Pro for every buyer a week later. Aggregate counters (`licenseRefresh: {ok, unauthorized, unknown, rotated, unavailable, limited, other}` integers) are added to the existing `GET /v1/metrics/real` payload; there is no key, email or customer id in them, and a nonzero `unavailable` or a zero `ok` after the signing switch is the canary.

Tier: `team` or `enterprise` when the lowercased `plan` or `tier` equals that word, `pro` when it equals `pro` or is absent on a subscription key. The issuer (`scripts/license-issuer.js`, `issueProToken({tier, customerId}, {now, env})`) refuses to emit a token without `exp`, self-verifies the token against the shipped public keys, requires a verified tier that is not `free`, returns `{token, exp}` or `null`, and never logs or returns key material. A plan change (Pro to Team) shows up at the next renewal, up to 7 days later.

Limiter: a `Map` from IP to `{count, windowStart}` (one-minute fixed windows), plus one global counter, capped at 10,000 entries with the oldest inserted entry evicted; it resets on deploy. The client IP is the last `X-Forwarded-For` element (the element appended by the proxy nearest the app; a client cannot forge the last one), falling back to the socket address when the header is absent. The existing code takes the first element for non-security logging. The first deploy confirms the header with one test request through the real edge, and if thumbgate.ai turns out to sit behind a second proxy the per-IP window collapses to the global one, which is why the global cap (600 per minute) is high enough for the whole user base's renewals (a few requests per install per week). The limiter is an abuse guard that runs before any I/O.

Kill switch: `THUMBGATE_LICENSE_REFRESH=off`. Rollback consequences are under Rollout.

### Client: verification (`scripts/license.js` and callers)

What `verifyLicense` does today, in order: (1) env `THUMBGATE_LICENSE`: accepted if it is a validly signed token; (2) other ThumbGate env keys (`THUMBGATE_API_KEY`, `THUMBGATE_PRO_KEY`, any `THUMBGATE_*_API_KEY`/`*_PRO_KEY`): accepted if signed or, enforcement off, if legacy shape; (3) `~/.config/thumbgate/license.json`: accepted if its token is validly signed; (4) `~/.thumbgate/license.json`: accepted if signed, or, enforcement off, if its `key` is a legacy shape. Signed tokens are accepted by `entitlement.verifyLicense`, which does not require `exp` (phase 2).

Changes:
- `isMarkerKey(key)`; `isLegacyKeyFormat` returns false for marker keys; `isValidKey` gains an `isMarkerKey` branch so activation keeps working. The activation error text in `bin/cli.js` ("Keys start with tg_") already holds for marker keys and is unchanged.
- Counted token: in the file `~/.thumbgate/license.json`, fields `token`, `tokenExp`, `tokenFor`. A token counts for an effective marker key K when it verifies against the shipped keys, has `exp`, `exp - iat <= MAX_TOKEN_LIFETIME_SECONDS`, is not expired, and `tokenFor` equals the first 16 hex characters of SHA-256(K). `tokenFor` is a consistency check (it stops a token for one key being reused after a key swap), not a security property: a user can edit it.
- Step 2: a marker key in env is never accepted by shape; it is Pro only if the file holds a counted token for it. Step 4: the file's `key` marker is never accepted by shape; Pro only with a counted token for it. A marker key with no counted token is not Pro. Steps 1 and 3 are unchanged. Legacy behavior is unchanged everywhere.
- Env-only wiring: a buyer with `THUMBGATE_API_KEY=tg_s_...` and no `key` in the file is supported. `thumbgate pro --refresh` takes the effective key from env, and writes `token`, `tokenExp` and `tokenFor` into `~/.thumbgate/license.json` (creating the file) without writing `key`. If the env key and the file's `key` differ, the env key wins and the token is stored for it, replacing a token for the file key.
- One choke point for local Pro decisions: `isProLicensed()` / `verifyLicense()`. Required changes to the other places that decide today:
  - `isPaidPro` in `scripts/rate-limiter.js` (the `THUMBGATE_API_KEY` early return): if the key is a marker key, defer to `isProLicensed()`; otherwise unchanged.
  - `defaultExempt` in `scripts/first-block-upsell.js` (same early return): same rule.
  - `resolveProKey()` in `scripts/pro-local-dashboard.js`, the function both `thumbgate pro` and `launchLocalServer` in `scripts/statusline-links.js` call to choose a key: it returns `null` for a marker key without a counted token, so neither launches the local dashboard (the dashboard server they start authorizes requests against that key only). `startLocalProDashboard` also refuses a marker key without a counted token (defense in depth). `thumbgate pro --activate` saves the key and attempts a refresh, then launches the dashboard only if `resolveProKey()` is non-null; otherwise it prints the renewal message.
  - `scripts/statusline-meta.js` already calls `isProLicensed`; its `tg_pro_` prefix rule does not match marker keys, so verification needs no change there.
  - `validateProKey` in `pro-local-dashboard.js` is unused and stays so.
  - A client that predates this change treats a marker key as an ordinary legacy key (Pro by shape). The leak persists on old clients until they update; signing is enabled only after most installs have the new release (see Key custody).
- Performance: verification of a marker key is memoized per process by the license file's mtime and size and the effective key, so repeated `isPaidPro` calls on the gate path cost one `stat`. On a transient read error the last good decision is kept for up to 5 minutes (marker keys only), so a Windows rename race cannot drop learned gates mid-session.

### Client: getting and renewing a token

- All writers of `~/.thumbgate/license.json` (`saveLicense` in `scripts/pro-local-dashboard.js`, `activateLicense` in `scripts/license.js`, and the refresh code) call `writeLicenseFile(patch)` in new `scripts/license-file.js`. It returns the file path (what `saveLicense` returns today), merges onto the existing JSON keeping `activatedAt`, `savedAt`, `version` and unknown fields, writes a temp file in the same directory and renames it, with mode 0600 (not enforced on Windows). Setting a different `key` drops `token`, `tokenExp`, `tokenFor`. It serializes writers with a lock file created exclusively (`wx`) next to the target, polling every 25 ms for at most 2 seconds and treating a lock older than 30 seconds as stale; it does not use the blocking wait of `withKeyStoreLock`.
- `thumbgate pro --activate <key>` (or `--key=`): save the key, then for a marker key call refresh once with a 5-second timeout, then run the existing hosted activation notice, then launch the dashboard only if `resolveProKey()` is non-null. A refresh failure prints "License renews at your next session start" and nothing else changes.
- `thumbgate pro --refresh [--quiet]` (flags parsed like the existing `pro` flags and listed in the `pro` usage text): refresh for the effective key. 200: store the token only after it verifies locally. 401: print "subscription inactive". 409: "this key was replaced, activate your new key". Other results: print the status and change nothing. `--quiet` suppresses output.
- Refresh calls go to `https://thumbgate.ai`, ignoring `THUMBGATE_API_URL`. `THUMBGATE_LICENSE_API_URL` overrides the host only when `NODE_ENV=test`.
- Renewal triggers. A new function `maybeSpawnLicenseRefresh()` (new `scripts/license-refresh.js`) is called from `sessionStart()` in `bin/cli.js` next to `maybeSpawnTeamPull()`, and from the startup of the MCP stdio server (`adapters/mcp/server-stdio.js`), so MCP-only setups renew too. It does nothing unless the effective key is a marker key, `CI` is unset, and either there is no counted token or the token is inside the renewal window. It claims the attempt by writing `lastTry` through `writeLicenseFile` only if the previous `lastTry` is older than the attempt gap, using a single non-blocking lock try (no waiting); if the claim fails it does not spawn. It then spawns `node <bin/cli.js> pro --refresh --quiet` detached with `stdio: 'ignore'` and unrefs it, as `maybeSpawnTeamPull` does. A claim without a successful spawn just waits for the next gap. The `gate-check` hot path is untouched.
- Timeline of one token: day 0 issue; day 4 renewal attempts begin at each trigger (at most every 6 hours); when under 2 days remain, `thumbgate pro` prints "Pro license renews by <YYYY-MM-DD>, run `thumbgate pro --refresh` if offline" as the first line of its output, and the status line (`scripts/statusline-meta.js`, appended to the tier label as ` (renews <MM-DD>)`) shows it; day 7 expiry. A laptop offline under 7 days keeps Pro; after that it returns to Pro at the first online trigger.
- Where renewal cannot run: CI runners (`CI` set), air-gapped machines, and cloud containers that never start a session or an MCP server. Documented workaround: run `thumbgate pro --refresh` in the environment's setup step (`scripts/cloud-setup.js` calls it when the effective key is a marker key), or set `THUMBGATE_LICENSE` to a token produced elsewhere (valid at most 7 days).
- Early warning: when enforcement is off, `thumbgate pro` prints, below the renewal line, one line for a legacy effective key ("this key is accepted by shape and will stop counting as Pro when enforcement is enabled"). No other output changes.

### Key custody and rotation

Owner-only steps in order:
1. Generate a new Ed25519 pair offline. Custody of the private half behind the shipped `tgk_fd49d8ab2055` (the key id in `config/entitlement-public-keys.json` today) is unknown, so it is not used for signing.
2. A follow-up PR (not this one) ships the new public key in `config/entitlement-public-keys.json`, audits what was ever signed under `tgk_fd49d8ab2055` including any token without `exp`, and removes that id in the same release if no customer holds such a token. Because steps 1 and 3 of `verifyLicense` accept `exp`-less tokens, an unknown private half is a standing forgery risk once enforcement is on; removal is the fix.
3. Wait until at least 90% of active installs run that release (`installVersions` in `GET /v1/metrics/real`; the owner decides). Marker keys issued after signing is enabled are Pro-by-shape on older clients until they update, which is the residual leak.
4. Set `THUMBGATE_ENTITLEMENT_PRIVATE_KEY` and `THUMBGATE_ENTITLEMENT_KID` in Railway. This is the only production switch: from then new subscription keys are marker keys.

Later rotation repeats steps 1 to 4 (new key first, switch the server after adoption). A client stores a refreshed token only after it verifies locally, so a mismatch never overwrites a working token. Compromise response: remove the public key in a release and rotate; outdated installs trust a removed key until they update, so a forged token (which chooses its own `exp`) is bounded only after phase 2. Tests generate a throwaway pair at run time; no key material is committed.

### Rollout and rollback

1. Merge with signing unconfigured: no behavior change (tests: `provisionApiKey` still returns `tg_`, the route returns 503 or 403).
2. After the owner steps above, run one staged trial in Stripe test mode: activate, cancel, observe the refresh return 401 and Pro end at token expiry. For this test only, the server honors `THUMBGATE_LICENSE_TTL_SECONDS` (60 to 691200) when `NODE_ENV=test`.
3. Rollback: unset the Railway variables. New keys revert to `tg_`, refresh returns 503, tokens already issued work until `exp`, and existing marker-key holders lose Pro at their token's expiry until signing is restored (so rollback must be quick, or those buyers receive a manual token). `THUMBGATE_LICENSE_REFRESH=off` has the same effect without touching keys.
4. First-week success thresholds: `licenseRefresh.ok` rises with marker-key holders; `unavailable` and `unknown` are 0 for known customers; `limited` under 1% of requests; refresh p95 under 300 ms server side (from the route's own timing log); legacy-install behavior unchanged (test suite).

### Honest gaps

- Up to 7 days of local Pro after a cancel; a subscription that is only `past_due` keeps its key until Stripe ends it (handled in phase 2).
- Legacy keys, made-up `tg_` strings, old clients, customers who keep an old active legacy key, and GitHub Marketplace cancellations (which record no revocation) keep shape-based Pro until phase 2.
- A restored-from-snapshot key store that lacks recent marker keys ends their Pro within 7 days (404). The store should be backed up off the volume (owner task, tracked separately).
- A token is a bearer credential for 7 days and carries the Stripe `customerId` (an identifier, not a secret).

## Alternatives

- **Bound and revoked client state machine** (the withdrawn first design): needed a hot-path trigger, a webhook change and many edge-case transitions; four review rounds found lockout risks. The key-prefix marker gives the same result for new keys with no client state.
- **Server verdict cache with no new key format:** the client would cache a server answer. It is the same thing as a token but unsigned and forgeable by editing a file, with no way to mark which keys must obey it. The marker is what lets legacy keys stay untouched.
- **Enforce entitlements by default now:** breaks every legacy key and gives them no way to get a token.
- **Issue tokens only at checkout and `invoice.paid`:** needs Stripe period tracking and a delivery channel for renewals; pull-based refresh reuses the key store's `active` flag.
- **Server-side gating of paid local features:** the only real wall, but local features run in the user's process; hosted features already follow the key store.
- **Per-check online validation:** latency on every hook and no offline use; a 7-day token is the cached grace period.
- **Trial-end cap on tokens:** trial end is not stored on the key record and a stale cap would cut off converting customers.
- **`tgs_` prefix instead of `tg_s_`:** clients without the change would reject it at activation; `tg_s_` degrades to today's behavior.

## Files

- `docs/designs/2026-12-22-signed-pro-keys-phase1.md` (this doc) and `docs/designs/reviews/2026-12-22-signed-pro-keys-phase1/`
- `scripts/license-issuer.js` (new): `issueProToken`, `isSigningConfigured`, `LICENSE_TOKEN_TTL_SECONDS`.
- `scripts/license-file.js` (new): `writeLicenseFile`, `tokenForKey`.
- `scripts/license-refresh.js` (new): `maybeSpawnLicenseRefresh`, `refreshLicense` (client HTTP call and store).
- `scripts/billing.js`: marker prefix in `provisionApiKey` (including the reuse path) and `rotateApiKey`, `loadKeyStoreChecked`, `getRefreshDecision`.
- `src/api/server.js`: `POST /v1/license/refresh`, limiter, `licenseRefresh` counters in `GET /v1/metrics/real`.
- `scripts/license.js`: marker key rules, counted-token logic, `MAX_TOKEN_LIFETIME_SECONDS`.
- `scripts/rate-limiter.js`: `isPaidPro` marker branch.
- `scripts/first-block-upsell.js`: `defaultExempt` marker branch.
- `scripts/pro-local-dashboard.js`: `resolveProKey` and `startLocalProDashboard` guards, `saveLicense` uses `writeLicenseFile`.
- `scripts/statusline-meta.js`: renewal label only.
- `scripts/cloud-setup.js`: run `thumbgate pro --refresh` for marker keys.
- `bin/cli.js`: `pro --activate` and `pro --refresh` flow, usage text, renewal and early-warning lines, `maybeSpawnLicenseRefresh()` in `sessionStart()`.
- `adapters/mcp/server-stdio.js`: call `maybeSpawnLicenseRefresh()` at startup.
- `package.json`: add `scripts/license-issuer.js`, `scripts/license-file.js` and `scripts/license-refresh.js` to the published `files` allowlist (the allowlist lists scripts individually, so new modules otherwise fail with `MODULE_NOT_FOUND` after publish), and update any packaging test that pins the list.
- `tests/license-issuer.test.js`, `tests/license-marker-keys.test.js`, `tests/license-refresh-route.test.js`, `tests/license-file.test.js` (new)
- `.changeset/signed-pro-keys-phase1.md`: minor bump, text "New subscription keys are signed-token keys; cancelled buyers lose local Pro within 7 days".

If the diff exceeds 1,000 changed lines (the repo cap), commits 1 and 2 below ship as one PR and commit 3 as a second.

## Detailed Implementation Plan

Three commits, each leaving the build green. Commit 2 can ship marker keys before commit 3 only because signing is unconfigured until the owner switches it on.

1. **Issuer, file helper, packaging.** `license-issuer.js`, `license-file.js`, `package.json` allowlist; tests: throwaway Ed25519 pair; no-`exp` refused; wrong or missing key gives null; `kid` not in keyset gives null; probe cache; merge keeps `activatedAt`; key swap drops token; torn file treated as empty; lock contention (two writers); stale lock; mode 0600.
2. **Server.** `billing.js` prefix, reuse path, `rotateApiKey` prefix, `loadKeyStoreChecked`, `getRefreshDecision`; route, limiter, counters. Tests per table row: 429, 403 (legacy key, garbage, over 128 characters, no store read), 503 (signing unset, kill switch, missing, corrupt store), 404, 409 after `rotateApiKey`, 401 after `disableCustomerKeys`, 403 `not_paid`, 402, 200; `getRefreshDecision` in isolation; `provisionApiKey` returns `tg_` with signing unset, `tg_s_` with signing set and kind `subscription`, `tg_` for credit packs, a new marker key when an active legacy key is reused; `rotateApiKey` keeps the prefix both ways; existing billing tests stay green.
3. **Client.** `license.js`, `rate-limiter.js`, `first-block-upsell.js`, `pro-local-dashboard.js`, `statusline-meta.js`, `cloud-setup.js`, `license-refresh.js`, `cli.js`, `server-stdio.js`. Tests: marker key without token is not Pro (env key via `isPaidPro`, file key, `defaultExempt`, `resolveProKey` returns null, `startLocalProDashboard` refuses); with a counted token it is; expired, over-ceiling, wrong `tokenFor`, and unverifiable tokens are not; env-only marker key with `--refresh` writes the file without `key`; env key different from file key; legacy keys unchanged in file and env; enforcement on still rejects legacy; stub-server refresh stores a token only after local verify, and 401, 409, 403, 503 and network errors change nothing; `maybeSpawnLicenseRefresh` spawns once per gap, never in CI, never for legacy keys, not when the token has more than 4 days left, and from the MCP startup; memoization and last-good-on-error; the renewal line text; existing `tests/license.test.js` and `tests/entitlement.test.js` pass unchanged.

## Accepted trade-offs

- Phase 1 closes the cancelled-buyer path only for new marker keys and clients with the change, and only while enforcement is off; the rest is phase 2.
- Up to 7 days of local Pro after cancel; plan changes take up to 7 days to show.
- Reusing an old active key keeps shape-based Pro for that customer.
- The per-IP limit can hit shared NAT; it is an abuse guard and clients retry at most every 6 hours.
