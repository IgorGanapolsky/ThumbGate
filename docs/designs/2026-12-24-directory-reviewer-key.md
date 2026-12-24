# Directory reviewer key: a time-limited key with sample data

Status: revision 4, 2026-12-24 (revision 3 got GO from the adversarial review and NO-GO from readiness: sweep could delete real tenants, undefined validation/`/mcp` interface; this revision fixes both and the majors). Design only, no code in this PR. Revision 1 got NO-GO (tier mapping, expiry in one place, REST bypass, read-only admin surface, tenant path, seeding, caps, key ids). Revision 2 got GO from comprehension and NO-GO from the adversarial review (one blocker: handlers that call `validateApiKey` directly, such as rotate-key, let a reviewer key mint a permanent uncapped key). This revision makes the key deny-by-default and answers the other findings.

## Problem

Anthropic's connector directory form asks for a test account the reviewer signs in with. Agents cannot type keys into forms, so a person pastes the key once at submission. ThumbGate has no safe key to hand out:

- `THUMBGATE_REVIEWER_KEY` is one operator secret in Railway. It never expires, runs against the operator's real data, and no agent can read it.
- A free key (`POST /v1/keys/free`) sees 3 tools, captures 2 a day, and has an empty tenant, so a reviewer cannot exercise the connector.
- Raising free limits for everyone is not acceptable.

Terms used here. Key store: the JSON store in `scripts/billing.js` holding every customer key, keyed by the raw key, guarded by `withKeyStoreLock`. Owner console: the `/admin` pages behind the owner's Google or Apple sign-in (`scripts/owner-admin.js`). Account tools: the 7 in `ACCOUNT_MCP_TOOLS`: `capture_feedback`, `feedback_stats`, `feedback_summary`, `search_lessons`, `retrieve_lessons`, `recall`, `prevention_rules`.

## Plan

### Key type

Raw key format: `tg_` plus 32 random hex characters (`crypto.randomBytes(16)`), never the `tg_s_` signed prefix. A key-store entry with `plan: 'directory_review'` (not `reviewer`, which is already a server role name), `source: 'directory_review'`, `active: true`, `expiresAt` (ISO), a random public `keyId` (12 hex chars from `crypto.randomBytes(6)`, independent of the key), a fresh random `customerId` (`dirrev-<16 random hex bytes>`, never derived from an install id or email) and `customerEmail: null`, `partition` (the tenant directory name, stored so revoke, sweep and the live check never recompute it), and the fields other readers expect: `usageCount: 0`, `createdAt`, `installId: null`, `remainingCredits: null`, `fulfilledOrderIds: []`, `subscriptionId: null`. `isDirectoryReviewKey(meta)` takes the entry and is true for `plan === 'directory_review'`.

### One liveness check everywhere

New `isKeyLive(meta, nowMs = Date.now())` in `scripts/billing.js`: `active`, credits not exhausted, and, when `expiresAt` is present, `Date.parse(expiresAt) > nowMs`. A present but unparseable `expiresAt` fails closed (not live). Keys without `expiresAt` behave exactly as today. It replaces the inline checks in `validateApiKey(key, { surface, nowMs } = {})` (the one signature; callers passing only a key are unchanged), `isUsableKey` in `src/api/server.js`, which also returns false for any `directory_review` entry because it has no surface (used by `getPaidAuthSessionEntry`, `findKeyByHash`, `findLinkedKey`), `findPaidKeyForEmail`, `listActiveStoreKeys` and `recordUsage`. So an expired key stops working for `/mcp`, a key-only dashboard session, a linked account and an OAuth refresh alike.

`/mcp` today treats an OAuth session as revoked only when at least one server key env var is set (`oauthKeyRevoked`). That condition moves: a session bound to a store key is revoked whenever `resolveAccountKeyIdentity` returns null, regardless of env keys. `tools/list` for a bearer that is a known account key but no longer live returns 401, not the public list. This changes behaviour for expired free and paid keys too (today they get the public list); a regression test pins the new behaviour for all three kinds.

### Interface between validation, identity and `/mcp`

- `validateApiKey` with `surface: 'connector'` returns, for a review key, `{ valid: true, plan, source, keyId, metadata }`; `buildHostedTenantIdentity(validation)` selects the Pro branch from `validation.source === 'directory_review'` (safe because the key is refused off-surface before this point).
- New `keyStatus(key)` in `scripts/billing.js` returns `live`, `expired`, `revoked` or `unknown`. `/mcp` uses it: a bearer that is `expired` or `revoked` (any key kind) gets 401 on `tools/list` and `tools/call`; `unknown` keeps today's behaviour.
- `resolveConnectorCaller` (the second `validateApiKey` call used to compute `isFreePlan`) passes `surface: 'connector'` too, and returns two new fields, `reviewKeyId` and `reviewKey: true`. Callers passing the surface: `resolveAccountKeyIdentity`, `resolveConnectorCaller` and the `/oauth/authorize` key check.
- In the `/mcp` handler the cap reservation sits after the blocked-args check and before `recordUsage`, only when `reviewKey` is true.
- `listActiveStoreKeys` includes live review keys (it only feeds the OAuth store's known keys at startup, grants nothing, and every call re-checks the key); without this a reviewer's OAuth session would be dropped at each deploy. Test: restart keeps the session.
- `getRefreshDecision` returns 403 for `source === 'directory_review'` (no reliance on its tier fallback); `recordAccountFirstBlock` with `allActivePaid` excludes them.

### Identity and tier

`buildHostedTenantIdentity` today maps any plan outside the paid names to `tier: 'free'`, which would refuse `recall` as Pro-only and cap `prevention_rules`. New explicit branch, taken only when the caller passed `surface: 'connector'` and the entry is live with `source === 'directory_review'`: `tier: 'pro'` and `free: false`. The pro tier is computed per request and never stored: the entry keeps `plan: 'directory_review'` and no `tier`, so `getRefreshDecision` and `recordAccountFirstBlock` (which read `plan` and `tier`) never see a paid-looking key. `findPaidKeyForEmail`, `linkKeyAccount` and `findLinkedKey` each get an explicit `isDirectoryReviewKey` exclusion, and `customerEmail` stays null. `isFreePlan` and `isConnectorOnlyKey` stay false for them, so `checkFreeAllowance` and `releaseFreeCapture` never run for this plan.

### Connector only, deny by default

Listing refusing routes one by one fails (rotate-key, billing usage, pro-activation, dashboard data handlers and the key sign-in all call `validateApiKey` without `isAuthorized`). So the key is refused at the source: `validateApiKey(key, { surface, nowMs })` returns `{ valid: false, reason: 'connector_only' }` for a `directory_review` entry unless the caller passes `surface: 'connector'`. Only `resolveAccountKeyIdentity`, `resolveConnectorCaller` and the `/oauth/authorize` key check pass it. Every other caller (REST, rotate, billing, dashboard, sessions, key sign-in) therefore refuses these keys without being enumerated. In addition `rotateApiKey`, `provisionApiKey` reuse paths and `linkKeyAccount` refuse a `directory_review` entry explicitly, so no copy of the plan can exist without `expiresAt`, `keyId` and `source`. Tests cover each route: rotate-key, `/v1/billing/usage`, `/v1/billing/pro-activation`, dashboard data, key sign-in and `/v1/*` through `isAuthorized`.

### Data and isolation

The tenant is the directory `buildHostedTenantIdentity(validateApiKey(key)).partition` returns, which is `FEEDBACK_DIR/tenants/hashDataIdentity('tenant', customerId)`; with a random `customerId` it is unique to the key. No `reviewer-` path convention is introduced.

Lifecycle:
Orchestration lives in the server route, which owns `hashDataIdentity`: pre-check, compute partition, call `seedDirectoryReviewTenant(partitionDir)` from `scripts/directory-review-key.js` (the directory is passed in, no import of server code), then `issueDirectoryReviewKey(entryFields)` from `scripts/billing.js`, then cleanup on failure. Repeated failed mints are not separately rate-limited; the admin session and the live cap bound them.
0. Pre-check: count live directory-review keys; refuse at 3 before any seeding.
1. Mint: derive the tenant partition from the generated `customerId` (not from `validateApiKey`, since no key exists yet), then build the sample tenant in `tenants/.dirrev-staging-<random>` by calling the real capture path under `withDataScope` for each record of `fixtures/directory-review-sample/seed.json` (one JSON array of about 12 `{ feedback, context, whatWentWrong, whatToChange, tags }` records, so the layout is whatever the tools read), write a `.directory-review` marker file, then rename it to the partition. Seeding through the capture path means no tool-specific file layout is hand-copied. The seed records are invented, about a fictional repo, with no real text, emails or paths. This runs outside `withKeyStoreLock`, because the lock waiter blocks the event loop and every `/mcp` call takes the lock.
2. Insert: inside `withKeyStoreLock`, count live directory-review keys (expired ones do not count); refuse with 409 `reviewer_key_limit` at 3; otherwise write the entry. On any failure after step 1, remove the tenant directory and insert nothing.
3. Use: `/mcp` account path with the 7 account tools. `ACCOUNT_MCP_BLOCKED_ARGS` still applies.
4. Expire or revoke: the key stops working at once (liveness check). Revoke sets `active: false` and deletes the tenant directory.
5. Sweep (outside the key-store lock, once at startup and every 24 h via an `unref`'d `setInterval`): delete (a) the partition of every directory-review entry that is expired or inactive, repeated each pass because an in-flight capture can recreate it after revoke, and (b) any `tenants/.dirrev-staging-*` directory, and any directory holding the `.directory-review` marker whose entry is gone or not live. A directory without the marker is never touched: paid, free-key and `sso_free_*` tenants have no marker. Store entries are never deleted by the sweep. Canary test: a paid tenant and an `sso_free_` tenant survive a sweep. Reviewer captures are free text from a stranger and must not persist.

Cost bound: Pro tier may trigger downstream work on capture (embeddings). At most 3 live keys times 50 captures a day bounds it to 150 captures a day.

### Limits

Only `plan === 'directory_review'`: 50 captures and 500 `tools/call` a day, UTC day. When a call fails, both the call count and (for `capture_feedback`) the capture count it reserved are refunded. Counters live in a new file `directory-review-usage.json` in `withoutDataScope(() => getFeedbackPaths()).FEEDBACK_DIR` (as `free-account-usage.json` does), which also holds `lastUsedAt` (rounded to the minute, written at most once a minute per key; the key store is not written for it), keyed by `keyId`, written by atomic temp-file rename (one server instance runs today; a second instance would need a shared store, noted not built), pruned of days older than 2, reserved synchronously before the call and released when the tool fails (the pattern `free-account-key.js` uses), not through the key-store lock. `tools/list` and refused calls do not count. At the cap the reviewer sees JSON-RPC error `-32004` (`-32003` is already used for a missing OAuth scope) "Daily limit for this review key reached; it resets at 00:00 UTC." Free numbers (3 tools, capture cap 2) are pinned by a test and free keys never reach this branch.

### Minting, listing, revoking

The admin gate today runs the owner-identity check, then `parseAdminRoute` (404 for unknown paths), then answers 405 to anything but GET or HEAD. The three routes are handled after the owner-identity check and before `parseAdminRoute`, each each requiring the existing owner-session check, with these exact results: mint 201, list 200, revoke 200, unknown or malformed `keyId` (12 lowercase hex) 404, cap reached 409 `reviewer_key_limit`, body missing or not JSON 400, wrong method 405 with an `Allow` header, `Origin` (or, if absent, `Sec-Fetch-Site: same-origin`) must match the site's own origin and a request with neither header is refused 403; and (`readSessionState` owner allowlist from `THUMBGATE_OWNER_EMAILS`); a key-only session gets 403, a bearer-only request (no cookie) gets the 404 the gate already returns, and a non-owner SSO session gets 403. Mint and revoke write one `console.log(JSON.stringify({ event: 'directory_review_key', action, keyId }))` line, never the key. List fields: `keyId`, `createdAt`, `expiresAt`, `callsToday`, `lastUsedAt`:
- `POST /v1/admin/reviewer-keys` body `{ "days": n }`, `Content-Type: application/json` required, `Origin` or `Sec-Fetch-Site: same-origin` required (the cookie is `SameSite=Lax`). `days` must be an integer 1 to 30, else 14. Response (`no-store`) contains the key once plus `keyId` and `expiresAt`.
- `GET /v1/admin/reviewer-keys` lists `keyId`, created, expires, calls today, last use (rounded to the minute, written at most once a minute per key). Never the raw key.
- `DELETE /v1/admin/reviewer-keys/:keyId` revokes by `keyId`. Raw keys are never accepted in a URL.

The key is plaintext in the key store, like every other key; "shown once" means the API shows it once. A retried mint creates a second key, accepted, bounded by the cap of 3. The admin page keeps the key in memory only (not storage, not URL).

Who clicks: a person. The mint page shows the key in a copy field, and CLAUDE.md forbids echoing keys into transcripts, so agents never drive the mint click or read the key; the owner mints, copies and pastes it into the directory form in one sitting (the one human step at submission). Agents may list and revoke through the same console without ever seeing a key.

### OAuth sign-in

No scope restriction: the 7-tool allowlist and the caps already bound the key, and rejecting the default scope (`mcp:read mcp:write`) would lock the reviewer out. `/oauth/authorize` trims the pasted key before storing `boundKey` (today it stores it untrimmed while validating the trimmed value); a test restarts the store and checks `boundKeyRef` still matches.

### Metrics

`getBillingSummary` (`activeKeys`, `activeCustomerIds`), the `api_key_first_usage` funnel event and revenue reports exclude `source: 'directory_review'` entries, and that event never uses the raw key as evidence for them.

### Tests (`tests/directory-review-key.test.js`, wired into `npm test`)

- Liveness: fake clock; expiry on `/mcp`, dashboard session, linked account, OAuth refresh; malformed `expiresAt` is not live; keys without `expiresAt` unchanged.
- Tier: `recall` and `prevention_rules` work for a reviewer; a free key still gets tier free; a reviewer key never counts as a paid key for an email and cannot be linked.
- Connector only: reviewer bearer gets 401 or 403 on `/v1/*` and cannot start a dashboard session.
- Sweep: a paid tenant and an `sso_free_` tenant survive; staging and orphaned marker directories are removed.
- Restart: a reviewer's OAuth session survives a store restart (`listActiveStoreKeys`); `/v1/license/refresh` returns 403.
- Isolation canaries: plant canary lessons in the operator store and a second tenant; run all 7 tools as a reviewer with hostile `tags`, `scope`, `includeShared`, `projectKey` and path arguments; canaries never appear and path arguments are refused.
- Limits: 50 captures and 500 calls then `-32004`; resets next UTC day; failure releases the reservation; free caps unchanged.
- Lifecycle: mint seeds; a failed insert removes the directory; the cap of 3 counts live keys only and holds under two concurrent mints; revoke and sweep delete the directory.
- Admin surface: owner session works; non-owner SSO, key-only session, bearer and cross-site request are refused; `days` 0, 31, "x" fall back to 14; list never returns a raw key.
- `tools/list` for an expired key is 401, for free, paid and review keys.
- Metrics: a review key adds nothing to billing summary counts or funnel events.

Live check after the next daily deploy: mint, sign in on `/mcp` from a throwaway client, call all 7 tools, revoke, confirm 401 on `/mcp` and that the tenant directory is gone.

## Alternatives

1. Reuse `THUMBGATE_REVIEWER_KEY`: no code, but never expires, sees real operator data, no agent can hand it over. Rejected.
2. Loosen free keys for everyone: breaks free limits. Rejected.
3. Separate demo server with its own data: isolation is clean, but a second deployment and code path. Rejected for now.
4. Mint endpoint guarded by `THUMBGATE_OPERATOR_KEY`: agents do not hold it, so a person would. Rejected for the owner session.
5. Give the key `plan: 'pro'` and rely on a short life: a paid-looking key would lend its plan to emails and work on REST. Rejected.

## Files

- `scripts/billing.js`: `isKeyLive`, `surface` option, refusals in `rotateApiKey`, `provisionApiKey` and `linkKeyAccount`, metrics exclusions, `validateApiKey(key, nowMs)`, `issueDirectoryReviewKey` (insert under lock with the live-count cap), `listDirectoryReviewKeys`, `revokeDirectoryReviewKey`, `recordUsage` liveness.
- `scripts/directory-review-key.js` (new): seeding, sweep, `isDirectoryReviewKey`, per-key daily counters.
- `src/api/server.js`: surface option at `resolveAccountKeyIdentity`, `resolveConnectorCaller` and the `/oauth/authorize` check, `isUsableKey`, `findPaidKeyForEmail`, `listActiveStoreKeys`, `buildHostedTenantIdentity` branch, `isAuthorized` refusal, `oauthKeyRevoked` condition, `tools/list` 401, caps in the `/mcp` handler, three admin routes before the 405 gate, startup sweep, key trimming in `/oauth/authorize`.
- `public/admin.html` (script is nonce-based, no inline handlers): a section with elements `#dirrev-days`, `#dirrev-mint`, `#dirrev-key` (copy field, cleared on navigation), `#dirrev-list`, calling the three routes with `fetch`; `scripts/owner-admin.js` changes only if `parseAdminRoute` needs the section name.
- `fixtures/directory-review-sample/`: invented sample data.
- `tests/directory-review-key.test.js`; `.changeset/directory-review-key.md`.
- Not touched: `config/mcp-allowlists.json`, `scripts/mcp-oauth.js`.

## Open risks for the reviews

Cross-tenant leakage through retrieval paths not covered by the canaries; the sweep deleting a directory still in use; extra lock call sites from the new key operations; a second server instance sharing counters.
