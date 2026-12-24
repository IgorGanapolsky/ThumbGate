# Directory reviewer key: a time-limited key with sample data

Status: revision 1, 2026-12-24. Design only, no code in this PR.

## Problem

Anthropic's connector directory asks for a test account that the reviewer signs in with. ThumbGate has no safe one to hand out:

- `THUMBGATE_REVIEWER_KEY` is a single operator secret in Railway. It never expires, it is read-only on the server's own shared data (real operator data), and an agent cannot read or type it.
- A free key (`POST /v1/keys/free`) sees 3 tools and 2 captures a day, which is too little for a reviewer to exercise the connector, and it has an empty data tenant, so searches return nothing.
- Raising the free limits for everyone to fix that is not acceptable.

We need a credential that opens every connector tool, on sample data only, expires by itself, is easy to revoke, and changes no limit for any other key.

## Plan

### Key type

A key-store key (same store as free and paid keys, `scripts/billing.js`) with `plan: 'reviewer'`, `source: 'directory_review'`, `expiresAt` (default 14 days, max 30), `active: true`. `validateApiKey` returns `{ valid: false, reason: 'expired' }` when `expiresAt` is in the past, for every key that carries one (existing keys have none, so nothing changes for them).

### Data

The key resolves to a tenant `tenants/reviewer-<hash>` through the existing `withDataScope`. On mint, that tenant is seeded from `fixtures/reviewer-sample/` (about 12 invented lessons and feedback entries about a fictional repo, no real customer text, no emails, no paths). It never reads or writes the operator tenant or any customer tenant. A reviewer capture lands in the sample tenant only and is wiped when the key expires.

### Tools and limits

Reviewer keys get the account tool list (`ACCOUNT_MCP_TOOLS`, 7 tools) plus nothing server-level, so the connector's own tool list is fully exercisable. Limits are per key: capture cap 50 a day and 500 calls a day for `plan: 'reviewer'` only. `FREE_ACCOUNT_TOOLS`, the free capture cap of 2 and every free or paid limit stay as they are; the new branch is keyed on `plan === 'reviewer'` and a test pins the free numbers.

### Minting and revoking without anyone typing a secret

- Mint: a button on the owner console (`/admin`, behind the existing Google or Apple owner sign-in) calls `POST /v1/admin/reviewer-keys` with the owner session, not a bearer secret. Body: `{ days }`. The response shows the key once. Agents drive the button in the signed-in browser; nobody reads an environment secret.
- List and revoke: `GET /v1/admin/reviewer-keys` (masked, with expiry and last use) and `DELETE /v1/admin/reviewer-keys/:id` set `active: false`. A revoked or expired key also stops any OAuth session bound to it, because the `/mcp` handler re-checks the key on every call (existing behaviour).
- Typing the key into the directory form is the one human step at submission, since agents cannot enter keys.
- At most 3 active reviewer keys at once; minting a fourth is refused.

### Hosted connector sign-in

The existing key sign-in on `/oauth/authorize` accepts a reviewer key like any account key. Nothing in `scripts/mcp-oauth.js` changes.

### Tests

`tests/reviewer-key.test.js`: expiry (fake clock), revoke, sample-tenant isolation (a capture is invisible to another tenant and the reviewer sees no operator data), tool list equals the 7 account tools, server-level tools refused, limits apply only to `plan: 'reviewer'`, free limits unchanged, mint cap of 3, owner-session required (a bearer free key is refused), response never repeats the key after mint, the store file holds the key only as the existing key store does. Live check after the daily deploy: mint, sign in on `/mcp` from a throwaway client, call each tool, revoke, confirm 401.

## Alternative

1. Reuse `THUMBGATE_REVIEWER_KEY`: no code, but it never expires, sees real operator data, and an agent cannot hand it over. Rejected.
2. Loosen free keys for everyone: breaks the free limits and gives strangers more access. Rejected.
3. Separate demo server with its own data: clean isolation, but a second deployment to run and a second code path to keep in step. Rejected for now; the sample tenant gives the same isolation inside the current server.
4. A mint endpoint guarded by `THUMBGATE_OPERATOR_KEY`: agents do not hold that key, so a person would have to. Rejected in favour of the owner session.

## Files

- `scripts/billing.js`: `expiresAt` check in `validateApiKey`, `issueReviewerKey`, `listReviewerKeys`, `revokeReviewerKey`.
- `scripts/free-account-key.js` or a new `scripts/reviewer-key.js`: seeding, caps, plan checks.
- `src/api/server.js`: three `/v1/admin/reviewer-keys` routes, per-plan limits in the `/mcp` handler.
- `fixtures/reviewer-sample/`: invented sample lessons.
- `public/admin` page: mint, list and revoke controls.
- `tests/reviewer-key.test.js`, wired into `npm test`; `.changeset/reviewer-key.md`.
- `config/mcp-allowlists.json` is not touched.

## Open risks the reviews should attack

Cross-tenant leakage through search, recall or ContextFS paths; key-store lock contention when seeding; a reviewer key used to farm free captures (caps and 14-day life bound it); expired keys with a live OAuth session.
