# Directory reviewer key: a time-limited key with sample data

Status: revision 11, 2026-12-24. Design only, no code in this PR. Review history is in `docs/designs/reviews/2026-12-24-directory-reviewer-key/`; each earlier revision was sent back for specific holes (free-tier mapping, expiry in one place, REST bypass, admin surface, sweep safety, seeding) and each is answered below.

## Problem

Anthropic's connector directory form asks for a test account the reviewer signs in with. Agents cannot type keys into forms, so a person pastes the key once at submission. ThumbGate has no safe key to hand out:

- `THUMBGATE_REVIEWER_KEY` is one operator secret in Railway. It never expires, runs against the operator's real data, and no agent can read it.
- A free key (`POST /v1/keys/free`) sees 3 tools, captures 2 a day, and has an empty tenant, so a reviewer cannot exercise the connector.
- Raising free limits for everyone is not acceptable.

Terms used here. Surface: which door a key is used at; `surface: 'connector'` means `/oauth/authorize` and `/mcp`, and every other caller (REST, dashboard, rotate, billing) has none. `boundKey`: the store key an OAuth session was signed in with. Operator key: `THUMBGATE_OPERATOR_KEY`, a server secret in Railway that agents do not hold. `tg_s_` key: a signed license key from the Pro marker flow, not a store key. `sso_free_*`: tenant directories of free accounts signed in by Google or Apple, which have no store entry. Funnel event: a row appended to the funnel ledger (for example `api_key_first_usage`). Changeset: the `.changeset/*.md` release note.  Key store: the JSON store in `scripts/billing.js` holding every customer key, keyed by the raw key, guarded by `withKeyStoreLock`. Owner console: the `/admin` pages behind the owner's Google or Apple sign-in (`scripts/owner-admin.js`). Account tools: the 7 in `ACCOUNT_MCP_TOOLS`: `capture_feedback`, `feedback_stats`, `feedback_summary`, `search_lessons`, `retrieve_lessons`, `recall`, `prevention_rules`.

## Plan

### Key type

Raw key format: `tg_` plus 32 random hex characters (`crypto.randomBytes(16)`), never the `tg_s_` signed prefix. A key-store entry with `plan: 'directory_review'` (not `reviewer`, which is already a server role name), `source: 'directory_review'`, `active: true`, `expiresAt` (ISO), a random public `keyId` (12 hex chars from `crypto.randomBytes(6)`, independent of the key), a fresh random `customerId` (`dirrev-` plus 32 hex characters (`crypto.randomBytes(16)`), never derived from an install id or email) and `customerEmail: null`, `partition` (the tenant directory name, stored so revoke, sweep and the live check never recompute it), and the fields other readers expect: `usageCount: 0`, `createdAt`, `installId: null`, `remainingCredits: null`, `fulfilledOrderIds: []`, `subscriptionId: null`. `isDirectoryReviewKey(meta)` is defined in `scripts/billing.js` and re-exported by `scripts/directory-review-key.js` (billing imports nothing from it), takes the entry and is true for `plan === 'directory_review'`.

### One liveness check everywhere

New `isKeyLive(meta, nowMs = Date.now())` in `scripts/billing.js`: `active`, credits not exhausted, and, when `expiresAt` is present, `Date.parse(expiresAt) > nowMs`. A present but unparseable `expiresAt` fails closed (not live). An expired entry returns `{ valid: false, reason: 'expired' }` and an inactive one `{ valid: false }`; `keyStatus` is derived from the same `isKeyLive`, so the two cannot diverge. Keys without `expiresAt` behave exactly as today. It replaces the inline checks in `validateApiKey(key, { surface, nowMs } = {})` (the one signature; callers passing only a key are unchanged), `isUsableKey` in `src/api/server.js`, which also returns false for any `directory_review` entry because it has no surface (used by `getPaidAuthSessionEntry`, `findKeyByHash`, `findLinkedKey`), `findPaidKeyForEmail`, `listActiveStoreKeys` and `recordUsage`. So an expired key stops working for `/mcp`, a key-only dashboard session, a linked account and an OAuth refresh alike.

`/mcp` today treats an OAuth session as revoked only when at least one server key env var is set (`oauthKeyRevoked`). That condition moves: a session is revoked when it has a non-empty `boundKey`, the key is not server-level, and `resolveAccountKeyIdentity` returns null, regardless of env keys. A session with no `boundKey` (older sessions) is not revoked; a test pins that. `tools/list` for a bearer whose key is `expired` or `revoked` returns 401, not the public list (an `exhausted` key is unchanged; see `keyStatus` below). This changes behaviour for expired free and paid keys too (today they get the public list); a regression test pins the new behaviour for all three kinds.

### Interface between validation, identity and `/mcp`

- `validateApiKey` with `surface: 'connector'` returns, for a review key, every field it returns today (`valid`, `customerId`, `plan`, `metadata` and the rest) plus `source` and `keyId` (returned only when the entry has them, so existing keys are unchanged); `buildHostedTenantIdentity(validation)` selects the Pro branch from `validation.source === 'directory_review'` (safe because the key is refused off-surface before this point).
- New `keyStatus(key)` in `scripts/billing.js` returns `live`, `expired`, `revoked`, `exhausted` (credits at zero) or `unknown`. `/mcp` calls it on `callerKey` from `resolveConnectorCaller` (the key bound to an OAuth session, or the raw bearer), never on the OAuth access token. `expired` and `revoked` give 401 on `tools/list` and `tools/call` (an MCP client then re-authenticates); `exhausted`, `unknown`, an email-SSO session (`key: ''`) and the server env keys keep today's behaviour. A paid key disabled by `disableCustomerKeys` now also gets 401 on `tools/list`; this is intended and goes in the changeset. Tests cover a free, a paid and a review key, an SSO session and a server key.
- `resolveConnectorCaller` (the second `validateApiKey` call used to compute `isFreePlan`) passes `surface: 'connector'` too, and returns two new fields, `reviewKeyId` and `reviewKey: true`. Callers passing the surface: `resolveAccountKeyIdentity`, `resolveConnectorCaller` and the `/oauth/authorize` key check.
- In the `/mcp` handler the cap reservation sits after the blocked-args check and before the tool call, only when `reviewKey` is true.
- `listActiveStoreKeys` includes live review keys (it only feeds the OAuth store's known keys at startup, grants nothing, and every call re-checks the key); without this a reviewer's OAuth session would be dropped at each deploy. A key that expires while the server runs stays in the known set until restart, which is harmless because each call re-checks. Test: restart keeps the session.
- `/v1/license/refresh` requires a `tg_s_` key (`/^tg_s_[0-9a-f]{32}$/`) and answers anything else, a review key (`tg_` plus 32 hex) included, 403 `not_a_marker_key`; it reads the store directly, so it is not one of the `validateApiKey` handlers; `getRefreshDecision(record, hasOtherActiveKey)` also returns 403 for `source === 'directory_review'` as an unreachable-by-design guard, unit-tested directly; `recordAccountFirstBlock` with `allActivePaid` excludes them.

`resolveRequestDataIdentity` calls `validateApiKey(token)` with no surface, so for a review bearer it sees `valid: false` and returns partition null, exactly as for any bogus bearer; every route already rejects an invalid key before data access, and a test pins that no `/v1/*` route reads the operator store for it. It is listed under Files with the other `validateApiKey` callers.

### Identity and tier

`buildHostedTenantIdentity` today maps any plan outside the paid names to `tier: 'free'`, which would refuse `recall` as Pro-only and cap `prevention_rules`. New explicit branch in `buildHostedTenantIdentity`, taken when `validation.source === 'directory_review'` (the validation only reaches it for a live entry on the connector surface, since it is refused elsewhere): `tier: 'pro'` and `free: false`. The pro tier is computed per request and never stored: the entry keeps `plan: 'directory_review'` and no `tier`, so `getRefreshDecision` and `recordAccountFirstBlock` (which read `plan` and `tier`) never see a paid-looking key. `findPaidKeyForEmail`, `linkKeyAccount` and `findLinkedKey` each get an explicit `isDirectoryReviewKey` exclusion, and `customerEmail` stays null. `isFreePlan` and `isConnectorOnlyKey` stay false for them, so `checkFreeAllowance` and `releaseFreeCapture` never run for this plan.

### Connector only, deny by default

Listing refusing routes one by one fails (rotate-key, billing usage, pro-activation, dashboard data handlers and the key sign-in all call `validateApiKey` without `isAuthorized`). So the key is refused at the source: `validateApiKey(key, { surface, nowMs })` returns `{ valid: false, reason: 'connector_only' }` for a `directory_review` entry unless the caller passes `surface: 'connector'`. Only `resolveAccountKeyIdentity`, `resolveConnectorCaller` and the `/oauth/authorize` key check pass it. Every other caller (REST, rotate, billing, dashboard, sessions, key sign-in) therefore refuses these keys without being enumerated. In addition `rotateApiKey`, `provisionApiKey` reuse paths and `linkKeyAccount` refuse a `directory_review` entry explicitly, so no copy of the plan can exist without `expiresAt`, `keyId` and `source`. `resolveConnectorCaller`'s own `validateApiKey` call passes the surface and a test exercises that exact path with a review key. A test lists the direct-`validateApiKey` handlers by name (rotate-key, `/v1/billing/usage`, `/v1/billing/pro-activation`, the dashboard data handlers, key sign-in; `/v1/license/refresh` is tested separately) so a new one added later fails it; every one returns 401 for a review bearer, and a review bearer on a `/v1/*` data route never reads the operator store. Tests cover each route: rotate-key, `/v1/billing/usage`, `/v1/billing/pro-activation`, dashboard data, key sign-in and `/v1/*` through `isAuthorized`.

### Data and isolation

The tenant is the directory `buildHostedTenantIdentity(validateApiKey(key, { surface: 'connector' })).partition` (at mint time it is computed from the generated `customerId` instead) returns, which is `FEEDBACK_DIR/tenants/hashDataIdentity('tenant', customerId)`; with a random `customerId` it is unique to the key. No `reviewer-` path convention is introduced.

Lifecycle:
Orchestration lives in the server route, which owns `hashDataIdentity`: pre-check, compute partition, call `seedDirectoryReviewTenant({ feedbackDir, partitionDir, tenantId, callTool, withDataScope })` (`feedbackDir` is the `FEEDBACK_DIR` root that `withDataScope` needs; on failure the route also removes the partition from `minting`) from `scripts/directory-review-key.js` (the directory is passed in, no import of server code), then `issueDirectoryReviewKey({ customerId, partition, days })` from `scripts/billing.js`, then cleanup on failure. Failed mints count toward the 6 per hour limit below, so they are bounded too.
0. Pre-check: count live directory-review keys; refuse at 3 before any seeding (409 `reviewer_key_limit`, same as step 2).
1. Mint: derive the partition from the generated `customerId` (no key exists yet), add it to an in-process `minting` set, and create `tenants/<partition>` directly (no staging name or rename: nothing can read it before the key exists). Write the marker `.directory-review` first, a JSON file `{ "mintedAt": "<ISO time>" }` written by temp file and rename, so a crash before the write leaves an empty directory (harmless, ignored) and a crash after it leaves a marker directory the sweep removes after 15 minutes, then seed by calling `callTool` directly (never the HTTP handler, so free caps, `recordUsage`, funnel events and `ACCOUNT_MCP_BLOCKED_ARGS` are not involved) under `withDataScope({ tenantId, feedbackDir })` for the final partition, with an `authContext` of tier pro, for each record of `fixtures/directory-review-sample/seed.json` (`seed.json` holds exactly 12 `{ feedback, context, whatWentWrong, whatToChange, tags }` records), with a per-call option `options.seeding = true` passed to `callTool` (never a process-wide env var, which would also silence real tenants' concurrent captures) threaded `callTool` → `callToolInner` → `captureFeedback` (today `callToolInner(name, args)` takes no options), that skips `recordMcpToolTrace`, `recordToolCall`, `recordAuditEvent`, embeddings, the `first_feedback_capture` funnel event and the `activation-recorded.json` marker for that call; it is read by `callTool`'s `trace` closure and audit write (`server-stdio.js`), `callToolInner` and `captureFeedback`, and nowhere else, and tag routing (`routeEntryForTags`) and transcript matching are bypassed or shown fixture-safe by the seed test. `serverName: 'mcp-http'` is passed so local-only tools stay blocked. `callTool` still runs WriteGuard, the gate evaluation, the secret guard and session-handle auth before `callToolInner`; the seed test asserts none of them writes outside the tenant directory and none rejects a fixture record. Seeding is all or nothing: if any record is rejected by capture validation or quality gates, the mint fails (500, directory removed, no key inserted); the fixtures are tested against the real `callTool`. The records are invented, about a fictional repo, with no real text, emails or paths. This runs outside `withKeyStoreLock`, because the lock waiter blocks the event loop and every `/mcp` call takes the lock.
2. Insert: inside `withKeyStoreLock` (then remove the partition from `minting`), count live directory-review keys (expired ones do not count); refuse with 409 `reviewer_key_limit` at 3; otherwise write the entry. On any failure after step 1, remove the tenant directory and insert nothing.
3. Use: `/mcp` account path with the 7 account tools. `ACCOUNT_MCP_BLOCKED_ARGS` still applies.
4. Expire or revoke: the key stops working at once (liveness check). Revoke sets `active: false` and deletes the tenant directory.
5. Sweep (outside the key-store lock, once at startup and every 24 h via an `unref`'d `setInterval`): every stored `partition` is validated first: the entry's `customerId` must start with `dirrev-` and `hashDataIdentity('tenant', customerId)` (passed in by the server) must equal the stored `partition`, so an edited `partition` pointing at a paid tenant is skipped and logged; it must also match `^tenant_[0-9a-f]{24}$` (the shape `hashDataIdentity('tenant', id)` returns; a test mints through the real function so the pattern cannot drift) and resolved strictly under `FEEDBACK_DIR/tenants`; anything else is skipped and logged). Revoke applies the same check before deleting. It deletes (a) the partition of every directory-review entry that is expired or inactive, repeated each pass because an in-flight capture can recreate it after revoke, and (b) any directory holding the `.directory-review` marker whose entry is gone or not live, but only when the marker's `mintedAt` is older than 15 minutes and the partition is not in the in-process `minting` set. If the key store fails to parse (the sweep reads it with `loadKeyStoreChecked().healthy`, because `loadKeyStore()` swallows parse errors into an empty store), or is empty while marker directories exist, rule (b) is skipped and the sweep logs it, so a corrupt read cannot delete live reviewers' data. Empty marker-less directories (a crash before the marker write) are harmless and ignored. Rule (b) never touches a directory without the marker, and rule (a) touches only a partition that passed the identity check above: paid, free-key and `sso_free_*` tenants have no marker. It also prunes counter rows of unknown or dead `keyId`s. Store entries are never deleted. Tests: a paid tenant and an `sso_free_` tenant survive; a sweep during a mint leaves the new tenant; a hand-edited `partition` (empty, `..`) is skipped; a key store that is empty while marker directories exist removes nothing and the sweep logs it (rule (b) is skipped, as above).

Cost bound: Pro tier may trigger downstream work on capture (embeddings). At most 3 live keys times 50 captures a day bounds it to 150 captures a day.

### No `recordUsage` for review keys

The `/mcp` handler skips `recordUsage` for `reviewKey` calls: they have no credits, the per-key counter replaces `usageCount`, it avoids a key-store write under the lock per call, and the `api_key_first_usage` funnel event (which carries the raw key) never fires for them.

### Limits

Only `plan === 'directory_review'`: 50 captures and 500 `tools/call` a day, UTC day. A call fails when it throws or the result has `isError`. Then only the capture reservation is refunded; the call count stays spent, so failing calls cannot be spammed past 500. Counters live in a new file `directory-review-usage.json` in `withoutDataScope(() => getFeedbackPaths()).FEEDBACK_DIR` (as `free-account-usage.json` does), which also holds `lastUsedAt` (rounded to the minute, written at most once a minute per key; the key store is not written for it), keyed by `keyId`, written by atomic temp-file rename (one server instance runs today; a second instance would need a shared store, noted not built), pruned of days older than 2, reserved synchronously before the call and released as follows: a failed capture gives back its capture reservation only (the pattern `free-account-key.js` uses), not through the key-store lock. `tools/list` and refused calls do not count. At the cap the reviewer sees HTTP 200 with JSON-RPC error `-32004` (`-32003` is already used for a missing OAuth scope) "Daily limit for this review key reached; it resets at 00:00 UTC." Free numbers (3 tools, capture cap 2) are pinned by a test and free keys never reach this branch.

### Minting, listing, revoking

The admin gate today runs the owner-identity check, then `parseAdminRoute` (404 for unknown paths), then answers 405 to anything but GET or HEAD. The three routes are handled after the owner-identity check and before `parseAdminRoute`. Order of checks for every route: (1) owner session (the server computes `isOwner` from `THUMBGATE_OWNER_EMAILS` and passes it to `readSessionState`): a key-only session or non-owner SSO session gets 403, and a request with no session gets the 404 the gate already returns (intentional, unchanged); (2) for POST and DELETE, the request origin must equal the origin of `buildPublicUrl(hostedConfig)` (never the `Host` or `X-Forwarded-Host` header): an `Origin` header that differs or is `null` is refused 403, and with no `Origin`, `Sec-Fetch-Site` must be `same-origin` (`same-site` and `cross-site` are refused); (3) `Content-Type: application/json`; (4) body. Results: mint 201, list 200, revoke 200, unknown or malformed `keyId` (12 lowercase hex) 404, cap reached 409 `reviewer_key_limit`, body missing or not JSON 400, wrong method 405 with an `Allow` header. Mint is limited to 6 per hour in process (429). Mint and revoke write one `console.log(JSON.stringify({ event: 'directory_review_key', action, keyId }))` line, never the key.

- `POST /v1/admin/reviewer-keys` body `{ "days": n }`, (the cookie is `SameSite=Lax`, hence the origin check above). `days` must be an integer 1 to 30, else 14. Response (`no-store`) contains the key once plus `keyId` and `expiresAt`.
- `GET /v1/admin/reviewer-keys` lists `keyId`, created, expires, calls today, last use (rounded to the minute, written at most once a minute per key). Never the raw key.
- `DELETE /v1/admin/reviewer-keys/:keyId` revokes by `keyId`. Raw keys are never accepted in a URL.

The key is plaintext in the key store, like every other key; "shown once" means the API shows it once. A retried mint creates a second key, accepted, bounded by the cap of 3. The admin page keeps the key in memory only (not storage, not URL).

Who clicks: a person. The mint page shows the key in a copy field, and CLAUDE.md forbids echoing keys into transcripts, so agents never drive the mint click or read the key; the owner mints, copies and pastes it into the directory form in one sitting (the one human step at submission). Every route needs the owner's own session, so agents do not list, mint or revoke; they must not reuse the owner's login. Expiry (14 days by default, 30 at most) and the cap of 3 are the bound if a key leaks before the owner revokes it; a separate revoke credential is out of scope here.

### OAuth sign-in

No scope restriction: the 7-tool allowlist and the caps already bound the key, and rejecting the default scope (`mcp:read mcp:write`) would lock the reviewer out. `/oauth/authorize` trims the pasted key before storing `boundKey` (today it stores it untrimmed while validating the trimmed value); a test restarts the store and checks `boundKeyRef` still matches.

### Metrics

`getBillingSummary` (`activeKeys`, `activeCustomerIds`), the `api_key_first_usage` funnel event, `backfillHostedAccountActivations` (`includeActivePaidKeys`), `paymentAccessCheck` in `scripts/owner-admin.js` (so a review key never counts as an active paid key or as access without Stripe payment, and never flips the owner board to review) and revenue reports exclude `source: 'directory_review'` entries, and that event never uses the raw key as evidence for them.

### Module API

`scripts/billing.js` (all take the key store under `withKeyStoreLock`): `issueDirectoryReviewKey({ customerId, partition, days })` generates the raw key and `keyId`, returns `{ key, keyId, expiresAt }` or throws `{ code: 'reviewer_key_limit' }` when 3 are live; `listDirectoryReviewKeys()` returns entries without raw keys; `revokeDirectoryReviewKey(keyId)` sets `active: false` and returns `{ partition, customerId }` (or null if unknown), so the route can run the same identity check as the sweep (`customerId` starts with `dirrev-` followed by 32 hex characters and `hashDataIdentity('tenant', customerId)` equals `partition`) before deleting; `keyStatus(key)`; `isKeyLive(meta, nowMs)`. `scripts/directory-review-key.js`: `seedDirectoryReviewTenant({ feedbackDir, partitionDir, tenantId, callTool, withDataScope })` (dependencies passed in, so no import of server code), `sweepDirectoryReviewTenants({ feedbackDir, store, minting, hashDataIdentity, nowMs })` (the identity check is a shared helper `isReviewPartition(entry, hashDataIdentity)`; it caches results per entry within one pass), `reserve(keyId, kind)`, `release(keyId, kind)` (`kind` is `'call'` or `'capture'`) and `readUsage(keyId)` over `directory-review-usage.json`, and the `minting` Set exported from this module and imported by the server route. The route deletes the directory after `revokeDirectoryReviewKey` returns the partition, and again 10 seconds later (an `unref`'d timer) to catch a capture that was in flight. The 6 per hour mint limit resets on restart; the live cap of 3 is the real bound.

### Tests (`tests/directory-review-key.test.js`, wired into `npm test`)

- Liveness: fake clock; expiry on `/mcp` with a review key; expiry on the dashboard session, linked account and OAuth refresh paths with a fixture non-review key that carries `expiresAt` (review keys are refused on those paths outright); malformed `expiresAt` is not live; keys without `expiresAt` unchanged.
- Tier: `recall` and `prevention_rules` work for a reviewer; a free key still gets tier free; a reviewer key never counts as a paid key for an email and cannot be linked.
- Connector only: reviewer bearer gets 401 on `/v1/*` and cannot start a dashboard session.
- Sweep: a paid tenant and an `sso_free_` tenant survive; orphaned marker directories older than 15 minutes are removed.
- Restart: a reviewer's OAuth session survives a store restart (`listActiveStoreKeys`); `/v1/license/refresh` returns 403 `not_a_marker_key`.
- Isolation canaries: plant canary lessons in the operator store and a second tenant; run all 7 tools as a reviewer with hostile `tags`, `scope`, `includeShared`, `projectKey` and path arguments; canaries never appear and path arguments are refused.
- Limits: 50 captures and 500 calls then `-32004`; resets next UTC day; a failed capture releases its capture reservation but not the call count; free caps unchanged.
- Seeding: every record in `seed.json` is accepted, seeding leaves operator telemetry, the funnel ledger, the audit file and the free-account usage file byte-identical, the tenant directory holds only the files capture writes for a lesson in a tenant (the lesson logs, `RECENT-THUMBS.md` and the marker; the test lists the exact set), and after mint `recall`, `search_lessons` and `prevention_rules` through `/mcp` return sample data.
- Lifecycle: mint seeds; a failed insert removes the directory; the cap of 3 counts live keys only and holds under two concurrent mints; revoke and sweep delete the directory.
- Admin surface: owner session works; non-owner SSO, key-only session, bearer and cross-site request are refused; `days` 0, 31, "x" fall back to 14; list never returns a raw key.
- `tools/list` for an expired key is 401, for free, paid and review keys.
- Metrics: a review key adds nothing to billing summary counts, funnel events, account activations or the owner payment-access check.
- Sweep identity: a review entry whose `partition` is edited to a paid tenant's partition is skipped and the paid tenant survives.

Live check after the next daily deploy: mint, sign in on `/mcp` from a throwaway client, call all 7 tools, revoke, confirm 401 on `/mcp` and that the tenant directory is gone.

## Alternatives

1. Reuse `THUMBGATE_REVIEWER_KEY`: no code, but never expires, sees real operator data, no agent can hand it over. Rejected.
2. Loosen free keys for everyone: breaks free limits. Rejected.
3. Separate demo server with its own data: isolation is clean, but a second deployment and code path. Rejected for now.
4. Mint endpoint guarded by the operator key: no agent holds that key, so a person would have to type it, and a long-lived server secret would then sit in a request header. The owner session needs no secret to be handled. Rejected.
5. Give the key `plan: 'pro'` and rely on a short life: a paid-looking key would lend its plan to emails and work on REST. Rejected.

## Files

- Planned changes (none made in this PR). `scripts/billing.js`: `isKeyLive`, `keyStatus`, `isDirectoryReviewKey`, `surface` option, refusals in `rotateApiKey`, `provisionApiKey` and `linkKeyAccount`, metrics exclusions, `validateApiKey(key, { surface, nowMs })`, `issueDirectoryReviewKey` (insert under lock with the live-count cap), `listDirectoryReviewKeys`, `revokeDirectoryReviewKey`, `recordUsage` liveness.
- `scripts/directory-review-key.js` (new): seeding, sweep, `isDirectoryReviewKey`, per-key daily counters.
- `adapters/mcp/server-stdio.js` and `scripts/feedback-loop.js`: the `options.seeding` threading above.
- `src/api/server.js`: `resolveRequestDataIdentity` (unchanged behaviour, pinned by test), surface option at `resolveAccountKeyIdentity`, `resolveConnectorCaller` and the `/oauth/authorize` check, `isUsableKey`, `findPaidKeyForEmail`, `listActiveStoreKeys`, `buildHostedTenantIdentity` branch, `isAuthorized` refusal, `oauthKeyRevoked` condition, `tools/list` 401, caps in the `/mcp` handler, three admin routes before the 405 gate, startup sweep, key trimming in `/oauth/authorize`.
- `public/admin.html` (script is nonce-based, no inline handlers): a section with elements `#dirrev-days`, `#dirrev-mint`, `#dirrev-key` (copy field, cleared on navigation), `#dirrev-list`, calling the three routes with `fetch`; `scripts/owner-admin.js`: the `paymentAccessCheck` exclusion for `source: 'directory_review'` (and the section name in `parseAdminRoute` if needed); `scripts/dashboard.js`: the `backfillHostedAccountActivations` exclusion, applied before it hashes `keySig` from `customerId`.
- `fixtures/directory-review-sample/`: invented sample data.
- `tests/directory-review-key.test.js`; `.changeset/directory-review-key.md`.
- Not touched: `config/mcp-allowlists.json`, `scripts/mcp-oauth.js`.

## Open risks for the reviews

Cross-tenant leakage through retrieval paths not covered by the canaries; the sweep deleting a directory still in use; extra lock call sites from the new key operations; a second server instance sharing counters.

<!-- design-review
verdict: GO
doc_sha256: 427e2493bf9b9aa19383b5a22641f882936c104dba08fc81486cbe113b87f848
author_run: author-reviewer-key-r11b
stamped_at: 2026-12-24T15:55:14Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-24-directory-reviewer-key/comprehension.md
report_sha256 comprehension: 1593a5cdf04b6081aad2ff01badff229f92568201c6ce04ce2499f9e0610b2d4
review adversarial: docs/designs/reviews/2026-12-24-directory-reviewer-key/adversarial.md
report_sha256 adversarial: f5881a27caec04b6c2aca4e8135535698868fc6caab23c82db45aafa52325efb
review readiness: docs/designs/reviews/2026-12-24-directory-reviewer-key/readiness.md
report_sha256 readiness: 5f998454127ff6e882661c183fd98dceed11e8d82457f62d64b51a302b3f0968
-->
