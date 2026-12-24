# Directory reviewer key: a time-limited key with sample data

Status: revision 2, 2026-12-24. Design only, no code in this PR. Revision 1 got NO-GO from the comprehension and adversarial reviews (tier mapping, expiry enforced in one place only, REST bypass, read-only admin surface, tenant path, seeding and wipe, caps, key-id mechanics); this revision answers each.

## Problem

Anthropic's connector directory form asks for a test account the reviewer signs in with. Agents cannot type keys into forms, so a person pastes the key once at submission. ThumbGate has no safe key to hand out:

- `THUMBGATE_REVIEWER_KEY` is one operator secret in Railway. It never expires, runs against the operator's real data, and no agent can read it.
- A free key (`POST /v1/keys/free`) sees 3 tools, captures 2 a day, and has an empty tenant, so a reviewer cannot exercise the connector.
- Raising free limits for everyone is not acceptable.

Terms used here. Key store: the JSON store in `scripts/billing.js` holding every customer key, keyed by the raw key, guarded by `withKeyStoreLock`. Owner console: the `/admin` pages behind the owner's Google or Apple sign-in (`scripts/owner-admin.js`). Account tools: the 7 in `ACCOUNT_MCP_TOOLS`: `capture_feedback`, `feedback_stats`, `feedback_summary`, `search_lessons`, `retrieve_lessons`, `recall`, `prevention_rules`.

## Plan

### Key type

A key-store entry with `plan: 'directory_review'` (not `reviewer`, which is already a server role name), `source: 'directory_review'`, `active: true`, `expiresAt` (ISO), a random public `keyId` (12 hex chars from `crypto.randomBytes(6)`, independent of the key), a fresh random `customerId` (`dirrev-<16 random hex bytes>`, never derived from an install id or email) and `customerEmail: null`.

### One liveness check everywhere

New `isKeyLive(meta, nowMs = Date.now())` in `scripts/billing.js`: `active`, credits not exhausted, and, when `expiresAt` is present, `Date.parse(expiresAt) > nowMs`. A present but unparseable `expiresAt` fails closed (not live). Keys without `expiresAt` behave exactly as today. It replaces the inline checks in `validateApiKey(key, nowMs)` (which gains the optional clock for tests), `isUsableKey` in `src/api/server.js` (used by `getPaidAuthSessionEntry`, `findKeyByHash`, `findLinkedKey`), `findPaidKeyForEmail`, `listActiveStoreKeys` and `recordUsage`. So an expired key stops working for `/mcp`, a key-only dashboard session, a linked account and an OAuth refresh alike.

`/mcp` today treats an OAuth session as revoked only when at least one server key env var is set (`oauthKeyRevoked`). That condition moves: a session bound to a store key is revoked whenever `resolveAccountKeyIdentity` returns null, regardless of env keys. `tools/list` for a bearer that is a known account key but no longer live returns 401, not the public list.

### Identity and tier

`buildHostedTenantIdentity` today maps any plan outside the paid names to `tier: 'free'`, which would refuse `recall` as Pro-only and cap `prevention_rules`. New explicit branch: `plan === 'directory_review' && source === 'directory_review' && isKeyLive(meta)` gives `tier: 'pro'` and `free: false` for the `/mcp` account path only. Everything else is unchanged. Because the key store treats `tier: 'pro'` as paid elsewhere, reviewer keys are excluded from `findPaidKeyForEmail`, `linkKeyAccount` and `findLinkedKey` (they can never lend a plan to a signed-in email and cannot be linked to an account), and `customerEmail` stays null. `isFreePlan` and `isConnectorOnlyKey` stay false for them, so `checkFreeAllowance` and `releaseFreeCapture` never run for this plan.

### Connector only, not REST

New `isDirectoryReviewKey(meta)`. `isAuthorized` refuses these keys on every `/v1/*` route (same refusal as free connector-only keys), and the key sign-in that creates dashboard sessions refuses them. They work on `/oauth/authorize` and `/mcp` only. This is what makes the per-key caps meaningful: there is no REST path around them.

### Data and isolation

The tenant is the directory `buildHostedTenantIdentity(validateApiKey(key)).partition` returns, which is `FEEDBACK_DIR/tenants/hashDataIdentity('tenant', customerId)`; with a random `customerId` it is unique to the key. No `reviewer-` path convention is introduced.

Lifecycle:
1. Mint: build the sample tenant in a temp directory beside the tenants folder from `fixtures/directory-review-sample/` (about 12 invented lessons and feedback entries about a fictional repo; no real text, emails or paths), then rename it into place. This runs outside `withKeyStoreLock`, because the lock waiter blocks the event loop and every `/mcp` call takes the lock.
2. Insert: inside `withKeyStoreLock`, count live directory-review keys (expired ones do not count); refuse with 409 `reviewer_key_limit` at 3; otherwise write the entry. On any failure after step 1, remove the tenant directory and insert nothing.
3. Use: `/mcp` account path with the 7 account tools. `ACCOUNT_MCP_BLOCKED_ARGS` still applies.
4. Expire or revoke: the key stops working at once (liveness check). Revoke sets `active: false` and deletes the tenant directory.
5. Sweep: on server start and daily, delete tenant directories of directory-review keys that are expired or inactive (reviewer captures are free text from a stranger and must not persist).

### Limits

Only `plan === 'directory_review'`: 50 captures and 500 `tools/call` a day, UTC day. Counters live in a new file `reviewer-usage.json` in the data dir, keyed by `keyId`, reserved synchronously before the call and released when the tool fails (the pattern `free-account-key.js` uses), not through the key-store lock. `tools/list` and refused calls do not count. At the cap the reviewer sees JSON-RPC error `-32003` "Daily limit for this review key reached; it resets at 00:00 UTC." Free numbers (3 tools, capture cap 2) are pinned by a test and free keys never reach this branch.

### Minting, listing, revoking

The admin gate today answers 405 to anything but GET or HEAD. New branch before it, for exactly these routes, each requiring the existing owner-session check (`readSessionState` owner allowlist from `THUMBGATE_OWNER_EMAILS`); a bearer key, a key-only session or a non-owner SSO session gets 403:
- `POST /v1/admin/reviewer-keys` body `{ "days": n }`, `Content-Type: application/json` required, `Origin` or `Sec-Fetch-Site: same-origin` required (the cookie is `SameSite=Lax`). `days` must be an integer 1 to 30, else 14. Response (`no-store`) contains the key once plus `keyId` and `expiresAt`.
- `GET /v1/admin/reviewer-keys` lists `keyId`, created, expires, calls today, last use (rounded to the minute, written at most once a minute per key). Never the raw key.
- `DELETE /v1/admin/reviewer-keys/:keyId` revokes by `keyId`. Raw keys are never accepted in a URL.

The key is plaintext in the key store, like every other key; "shown once" means the API shows it once. A retried mint creates a second key, accepted, bounded by the cap of 3. The admin page keeps the key in memory only (not storage, not URL).

Who clicks: the mint button is the owner's action in the owner's signed-in browser. An agent may drive that browser only when the owner has asked for a key in that moment; the key then appears in that agent's transcript, which is acceptable because it is sample-data-only, 14 days, revocable, and capped. Typing it into the directory form stays the human step.

### OAuth scopes

The connector sign-in grants the usual supported scopes; a directory-review key is limited to `mcp:read` and `mcp:feedback` if those are the scope names in `SUPPORTED_SCOPES`, checked in the build. `/oauth/authorize` trims the pasted key before storing `boundKey` (today it stores it untrimmed).

### Tests (`tests/directory-review-key.test.js`, wired into `npm test`)

- Liveness: fake clock; expiry on `/mcp`, dashboard session, linked account, OAuth refresh; malformed `expiresAt` is not live; keys without `expiresAt` unchanged.
- Tier: `recall` and `prevention_rules` work for a reviewer; a free key still gets tier free; a reviewer key never counts as a paid key for an email and cannot be linked.
- Connector only: reviewer bearer gets 401 or 403 on `/v1/*` and cannot start a dashboard session.
- Isolation canaries: plant canary lessons in the operator store and a second tenant; run all 7 tools as a reviewer with hostile `tags`, `scope`, `includeShared`, `projectKey` and path arguments; canaries never appear and path arguments are refused.
- Limits: 50 captures and 500 calls then `-32003`; resets next UTC day; failure releases the reservation; free caps unchanged.
- Lifecycle: mint seeds; a failed insert removes the directory; the cap of 3 counts live keys only and holds under two concurrent mints; revoke and sweep delete the directory.
- Admin surface: owner session works; non-owner SSO, key-only session, bearer and cross-site request are refused; `days` 0, 31, "x" fall back to 14; list never returns a raw key.
- `tools/list` for an expired key is 401.

Live check after the next daily deploy: mint, sign in on `/mcp` from a throwaway client, call all 7 tools, revoke, confirm 401 on `/mcp` and that the tenant directory is gone.

## Alternatives

1. Reuse `THUMBGATE_REVIEWER_KEY`: no code, but never expires, sees real operator data, no agent can hand it over. Rejected.
2. Loosen free keys for everyone: breaks free limits. Rejected.
3. Separate demo server with its own data: isolation is clean, but a second deployment and code path. Rejected for now.
4. Mint endpoint guarded by `THUMBGATE_OPERATOR_KEY`: agents do not hold it, so a person would. Rejected for the owner session.
5. Give the key `plan: 'pro'` and rely on a short life: a paid-looking key would lend its plan to emails and work on REST. Rejected.

## Files

- `scripts/billing.js`: `isKeyLive`, `validateApiKey(key, nowMs)`, `issueDirectoryReviewKey` (insert under lock with the live-count cap), `listDirectoryReviewKeys`, `revokeDirectoryReviewKey`, `recordUsage` liveness.
- `scripts/directory-review-key.js` (new): seeding, sweep, `isDirectoryReviewKey`, per-key daily counters.
- `src/api/server.js`: `isUsableKey`, `findPaidKeyForEmail`, `listActiveStoreKeys`, `buildHostedTenantIdentity` branch, `isAuthorized` refusal, `oauthKeyRevoked` condition, `tools/list` 401, caps in the `/mcp` handler, three admin routes before the 405 gate, startup sweep, key trimming in `/oauth/authorize`.
- `scripts/owner-admin.js` and `public/admin.html`: mint, list, revoke controls.
- `fixtures/directory-review-sample/`: invented sample data.
- `tests/directory-review-key.test.js`; `.changeset/directory-review-key.md`.
- Not touched: `config/mcp-allowlists.json`, `scripts/mcp-oauth.js`.

## Open risks for the reviews

Cross-tenant leakage through retrieval paths not covered by the canaries; the sweep deleting a directory still in use; lock contention from the new `recordUsage` liveness check; the scope names in `SUPPORTED_SCOPES`.
