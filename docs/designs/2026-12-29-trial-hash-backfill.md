# Backfill legacy trial hashes to scrypt s1

## Problem

CodeQL flagged `scripts/billing.js` (`#724`, `js/insufficient-password-hash`) for storing SHA-256 digests of canonical customer email addresses in `freeTrials`. Retaining a runtime `crypto.createHash('sha256')` lookup fallback in `trialEmailHash` cleared `#727`/`#728` elsewhere in PR `#7158` but re-triggered CodeQL `#732` on `scripts/billing.js`. Switching `trialEmailHash` directly to `crypto.scryptSync` without migrating existing `#7126` records (`<plan>:<sha256>`) would drop repeat-trial enforcement for trials recorded before this change ships.

## Plan

1. **Remove SHA-256 email hashing:** Simplify `trialEmailHash(rawEmail)` in `scripts/billing.js` to return only the 64-character hex `crypto.scryptSync(address, 'thumbgate-trial-email-v1', 32)` digest (or `''` for an empty address). Remove the `{ legacy: true }` SHA-256 path everywhere.
2. **Version new keys as `<plan>:s1:<scrypt>`:** Store and look up all new `freeTrials` records under `${plan}:s1:${hash}` so pre-migration keys (`/^([^:]+):[0-9a-f]{64}$/i`) and migrated/new keys (`<plan>:s1:<scrypt>`) are unambiguously distinguishable.
3. **Run idempotent lock-guarded backfill before any lookup:**
   - `parseLegacyTrialKey(key)` returns the `<plan>` prefix when `key` matches `/^([^:]+):([0-9a-f]{64})$/i` (which never matches `<plan>:s1:<scrypt>`), or `null` otherwise.
   - `hasLegacyFreeTrialKeys(freeTrials)` returns true only when at least one key matches `parseLegacyTrialKey`. When false (the steady state after migration), zero disk reads or migrations occur.
   - `backfillLegacyFreeTrialsInStore(store)` runs inside `withKeyStoreLock` before looking up `store.freeTrials`:
     - In `provisionApiKey`, it runs inside the existing `withKeyStoreLock` right before the `freeTrials` lookup and persists immediately via `saveKeyStore(store)` whenever `migrated > 0` (so even an early return on `trial_already_used` persists the migration).
     - In `isRepeatTrialOrder`, if `hasLegacyFreeTrialKeys(store.freeTrials)` is true, it calls `backfillLegacyFreeTrials()` (which acquires `withKeyStoreLock`, reloads the store, calls `backfillLegacyFreeTrialsInStore(store)`, saves if `migrated > 0`, and returns the store) before reading `store.freeTrials[`${trialPlan}:s1:${hash}`]`.
4. **Resolve email by `orderId` (trial log first, key store second):**
   - When legacy entries exist, build lookup maps once per backfill pass:
     - First map `sessionId -> normalizeEmail(customerEmail)` from `loadJsonlRecords(CONFIG.TRIAL_EMAIL_LEDGER_PATH)`. Trial email ledger takes precedence because `provisionApiKey` preserves an existing customer key's original `customerEmail`, which can differ from the trial checkout address.
     - Second map `orderId -> normalizeEmail(meta.customerEmail)` from `store.keys` (scanning `fulfilledOrderIds`, preferring active keys before disabled/rotated keys).
   - For each legacy `[oldKey, record]` entry:
     - Look up `email` for `record?.orderId` (trial email log first, key store fallback).
     - If found and `trialEmailHash(email)` is non-empty, compute `s1Key = \`${plan}:s1:${hash}\``. If `store.freeTrials[s1Key]` is not already set, write `store.freeTrials[s1Key] = record`. Delete `store.freeTrials[oldKey]`, mark `changed = true`, and increment `migrated`.
     - If no address is found, keep `store.freeTrials[oldKey]` untouched and increment `unresolved`.
   - When `migrated > 0 || unresolved > 0`, log counts only (e.g., `migrated` and `unresolved`), never email addresses or order IDs.
5. **Preserve original order access:** `provisionApiKey` continues returning early on `fulfilledOrderIds` before checking `freeTrials`, and migrated `s1` records preserve `{ orderId, at }` so replaying the original order sees `used.orderId === orderId` and continues receiving its key.

## Alternatives

- **Plain revert to `scryptSync` only:** Drops enforcement for existing `<plan>:<sha256>` records created after `#7126` merged. Rejected because production already contains `#7126` records.
- **Keep runtime SHA-256 fallback and dismiss CodeQL `#732`:** Violates security policy (no CodeQL alert dismissals) and fails CodeQL checks.
- **Read `store.keys` before the trial email ledger:** Misses the case where an existing customer key retained a different `customerEmail` than the trial checkout email stored in `trial-emails.jsonl`.
- **Delete unresolvable legacy records:** Risks silently losing audit markers if logs were temporarily unavailable or unattached; keeping and counting them is safe and reversible.

## Accepted trade-offs

Legacy `<plan>:<sha256>` entries that have neither a trial email ledger row nor a `fulfilledOrderIds` key carrying `customerEmail` cannot be hashed to `<plan>:s1:<scrypt>` without keeping SHA-256 in code. Retaining those unresolvable entries in `freeTrials` preserves audit visibility and avoids deleting data, while logging only the unresolved count avoids leaking PII.

## Files

- `scripts/billing.js`
- `tests/free-trial-limit.test.js`

## Detailed Implementation Plan

1. **`scripts/billing.js`:**
   - Simplify `trialEmailHash(rawEmail = '')` to remove `opts` and `crypto.createHash('sha256')`.
   - Add `parseLegacyTrialKey(key)`, `hasLegacyFreeTrialKeys(freeTrials)`, `buildLegacyTrialEmailMaps(store)`, `backfillLegacyFreeTrialsInStore(store)`, and `backfillLegacyFreeTrials()`.
   - Update `isRepeatTrialOrder(trialPlan, customerEmail, orderId)` to call `backfillLegacyFreeTrials()` when `hasLegacyFreeTrialKeys(store.freeTrials)` is true, then check `store.freeTrials[\`${trialPlan}:s1:${hash}\`]`.
   - Update `provisionApiKey(customerId, opts)` inside `withKeyStoreLock` right before checking `freeTrials`: call `backfillLegacyFreeTrialsInStore(store)`, call `saveKeyStore(store)` if `migrated > 0`, then check/write `${opts.freeTrial}:s1:${trialHash}`.
   - Remove `{ legacy: true }` call sites.
2. **`tests/free-trial-limit.test.js`:**
   - Update existing test for legacy records and add tests covering:
     - Seeded `<plan>:<sha256>` record + license key with `fulfilledOrderIds` migrates to `<plan>:s1:<scrypt>`, removes `<plan>:<sha256>`, blocks a new repeat order (`Legacy+new@acme.io`), allows the original order (`cs_test_legacy_order`) to still get its key, and is idempotent on repeat calls.
     - Trial email log `sessionId` address wins over a different `customerEmail` on an existing license key in `store.keys`.
     - Unresolvable legacy record (no address in log or key store) is preserved and logged by count only without leaking any email address.
