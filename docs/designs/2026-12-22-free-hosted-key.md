# Free hosted key for the Claude connector

Superseded in part by 2026-12-24-free-connector-recall.md: connector refusals no longer carry a pricing link.

## Problem

PR 6800 lets a key from the key store sign in to the hosted `/mcp` connector, but a fresh `npx thumbgate init` install has no such key, so nobody can use the connector without paying first. Entire's review called this out as a High finding.

## Plan

- `POST /v1/keys/free` takes an install id (the anonymous id the CLI already keeps) and returns one key per install. The same install always gets the same key (`provisionApiKey` reuses the active key for a customer id derived from a hash of the install id). The key is marked `plan: free`, `tier: Free`.
- `thumbgate connect` calls it and saves the key to `~/.thumbgate/hosted-key` (mode 0600). `thumbgate init` prints one line pointing to it.
- On `/mcp`, a free key is a normal account key (own data store, no server role, re-checked on every call) plus: only `capture_feedback`, `feedback_stats` and `feedback_summary` are listed and callable; `capture_feedback` is capped at 2 a day (same as the local free tier in `scripts/rate-limiter.js`); anything else returns a short message with the pricing link. A refused call never spends allowance.
- Abuse limit: 5 key requests an hour per network (last `X-Forwarded-For` entry, the one our proxy appends).

## Alternatives

- Ask users to sign up with an email first: more friction and needs an email flow; rejected for now.
- Put the free plan inside `scripts/billing.js`: that file is under the billing design-review area and the key store already supports `plan: free`, so a separate module keeps the change small.
- Limit by credits (`remainingCredits`): credits do not reset daily, so a per-day counter is needed.

## Files

- `scripts/free-account-key.js` (new)
- `src/api/server.js`
- `bin/cli.js`
- `package.json`
- `tests/free-account-key.test.js` (new)
- `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`
- `.changeset/free-hosted-key.md`

## Open points

- A free key does not turn into a paid key when the person pays: checkout creates its own customer. Linking them is a follow-up.
- The 3 active learned rules after a 7-day trial are a local-install rule; the connector has no rule engine to cap, so it is not enforced here.
