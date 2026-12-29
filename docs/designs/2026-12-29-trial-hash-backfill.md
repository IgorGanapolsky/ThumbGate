# Backfill legacy trial hashes to scrypt s1

## Problem

PR `#7126` introduced free-trial abuse limiting by storing SHA-256 digests of canonical customer email addresses in ThumbGate's JSON key store (`api-keys.json`, field `freeTrials`), causing CodeQL alert `#724` (`js/insufficient-password-hash` on `scripts/billing.js`). In PR `#7158` (which also resolved unrelated ReDoS alerts `#727`/`#728` in `scripts/egm-preflight.js`), retaining a runtime `{ legacy: true }` `crypto.createHash('sha256')` lookup fallback in `trialEmailHash` re-triggered CodeQL alert `#732` on `scripts/billing.js`. Under ThumbGate's zero-dismissal security policy, alerts must be resolved in code rather than dismissed. Switching `trialEmailHash` directly to `crypto.scryptSync` without migrating existing `<plan>:<sha256>` entries created since `#7126` would silently drop repeat-trial blocks for active production trials.

## Goals & Non-Goals

**Goals:**
- Remove all `crypto.createHash('sha256')` email hashing from `scripts/billing.js` so CodeQL `#724` and `#732` clear cleanly.
- Version `freeTrials` keys as `<plan>:s1:<scrypt>` (`s1` = `scryptSync` v1) so migrated/new entries and legacy `<plan>:<sha256>` entries are unambiguously distinct.
- Run an idempotent backfill under `withKeyStoreLock` before any `freeTrials` lookup when `THUMBGATE_TRIAL_LIMIT !== '0'` and legacy keys exist, resolving emails by `orderId` (`trial-emails.jsonl` `sessionId` first, then `store.keys` `fulfilledOrderIds`).
- Preserve existing unresolvable legacy records untouched in `store.freeTrials`, logging counts only (no email addresses), with zero lock/ledger/log churn after the first pass over an unchanged store and ledger.
- Preserve original-order replay behavior so replaying the order that initiated the trial still returns its license key.

**Non-Goals:**
- Hashing or migrating historical plain email addresses stored inside `trial-emails.jsonl` or `store.keys[*].customerEmail`.
- Modifying `fulfilledOrderIds`, key rotation behavior, or non-trial provisioning paths (`opts.freeTrial` unset or `THUMBGATE_TRIAL_LIMIT=0`).
- Changing the canonicalization rules in `canonicalizeEmailAddress` or the static domain-separated scrypt salt `'thumbgate-trial-email-v1'`.

## Plan

1. **System definitions & data model (background in `scripts/billing.js`):**
   - **Key store (`api-keys.json`):** File-backed JSON state read from `resolveKeyStoreReadPath()` via `loadKeyStore()` and atomically written to `CONFIG.API_KEYS_PATH` via `saveKeyStore(store)` under directory lock `withKeyStoreLock` (`acquireDirectoryLock` with 10 s timeout, 30 s stale lock, 20 ms `Atomics.wait`). `store.keys` maps API key strings to `{ customerId, customerEmail, active, fulfilledOrderIds, ... }`; `store.freeTrials` maps trial-limit keys to `{ orderId, at }`, where `orderId` is the Stripe Checkout Session ID (`cs_...`, matching `row.sessionId` in the trial email ledger).
   - **Trial email ledger (`trial-emails.jsonl`):** JSONL file resolved via `loadJsonlRecords(CONFIG.TRIAL_EMAIL_LEDGER_PATH, resolveLegacyBillingPath('trial-emails.jsonl'))` (which returns `[]` when missing or unreadable and skips malformed JSON lines). Rows record `{ sessionId, customerEmail, email?, status, ... }`.
   - **Email canonicalization (`trialEmailHash`):** Trims and lowercases raw email, runs `canonicalizeEmailAddress` (stripping `+tag` subaddressing from the local part), and for `gmail.com` / `googlemail.com` strips dots in the local part and normalizes domain to `gmail.com` (for example, `Legacy+new@acme.io` and `legacy@acme.io` produce the same canonical address `legacy@acme.io`). Helper `normalizeEmail` lowercases/trims emails for storage/matching without stripping `+tags`.
   - **Plan identifier (`<plan>` / `trialPlan` / `opts.freeTrial`):** `'pro'` or `'team'`. Feature toggle env var `THUMBGATE_TRIAL_LIMIT` disables trial-limit enforcement when `'0'` and defaults to enabled for any other/unset value. Both `isRepeatTrialOrder` (`used && used.orderId !== orderId`, called via `provisionCheckoutKey`, which wraps `provisionApiKey` for Stripe webhook and `getCheckoutSessionStatus` callers and re-checks ended/deactivated keys via `isRepeatTrialOrder`) and `provisionApiKey` (lock-guarded key issuance returning `reason: 'trial_already_used'` when `used.orderId !== orderId`) check `freeTrials`. `normalizeText` trims strings to non-empty text or `''`.

2. **Remove SHA-256 email hashing & version new keys (`<plan>:s1:<scrypt>`):**
   - Simplify `trialEmailHash(rawEmail = '')` in `scripts/billing.js` to return only the 64-character lowercase hex `crypto.scryptSync(address, 'thumbgate-trial-email-v1', 32).toString('hex')` digest (or `''` for an empty address). Remove `opts.legacy` and every `crypto.createHash('sha256')` call on email addresses in `scripts/billing.js` (and avoid `createHash('sha256')` on email literals in `tests/free-trial-limit.test.js`).
   - Use `${plan}:s1:${hash}` (`pro:s1:<64hex>` or `team:s1:<64hex>`) for all new `store.freeTrials` writes and lookups.

3. **Legacy detection, gating, and zero-churn steady state:**
   - `parseLegacyTrialKey(key)`: matches `/^([^:]+):[0-9a-f]{64}$/i` and returns `<plan>` (never matching `<plan>:s1:<scrypt>` because `s1:<scrypt>` contains two colons).
   - Guard `hasLegacyFreeTrialKeys(freeTrials)` with `Boolean(freeTrials && typeof freeTrials === 'object' && !Array.isArray(freeTrials))` before checking `Object.keys(freeTrials).some((k) => Boolean(parseLegacyTrialKey(k)))`.
   - Gate backfill on `process.env.THUMBGATE_TRIAL_LIMIT !== '0'` and, inside `provisionApiKey`, only run when `opts.freeTrial` is non-empty and `trialEmailHash(opts.customerEmail)` is truthy.
   - Maintain an in-process `noOpBackfillSignature` (computed by `resolveBackfillFileSignature()` as `'${target}:${st.ino}:${st.mtimeMs}:${st.size}'` across `resolveKeyStoreReadPath()` and each path returned by `resolveJsonlReadPaths(CONFIG.TRIAL_EMAIL_LEDGER_PATH, resolveLegacyBillingPath('trial-emails.jsonl'))`). Capture the candidate signature **before** `loadJsonlRecords` runs inside `withKeyStoreLock`, reset `noOpBackfillSignature = null` whenever `migrated > 0` or `unresolved === 0`, and set it when `migrated === 0 && unresolved > 0` (so a concurrent `appendTrialEmailRecord` during `scryptSync` invalidates the pre-captured signature instead of being masked). While `resolveBackfillFileSignature() === noOpBackfillSignature`, `isRepeatTrialOrder` skips `withKeyStoreLock`, `loadJsonlRecords`, and logs, and `provisionApiKey` (already holding `withKeyStoreLock`) skips `backfillLegacyFreeTrialsInStore`, `loadJsonlRecords`, and logs. Expose `_resetTrialBackfillCache()` for `tests/free-trial-limit.test.js` `beforeEach` isolation.

4. **Idempotent lock-guarded backfill & resolution order (`backfillLegacyFreeTrialsInStore` / `backfillLegacyFreeTrials`):**
   - `isRepeatTrialOrder(trialPlan, customerEmail, orderId)` short-circuits immediately when `THUMBGATE_TRIAL_LIMIT === '0'` or `!trialEmailHash(customerEmail)` before calling `loadKeyStore()`. When `hasLegacyFreeTrialKeys(store.freeTrials)` is true and `resolveBackfillFileSignature() !== noOpBackfillSignature`, it calls `backfillLegacyFreeTrials()`, which acquires `withKeyStoreLock`, re-checks `resolveBackfillFileSignature() === noOpBackfillSignature` to avoid duplicate first-pass scans under concurrency, re-loads the store, executes `backfillLegacyFreeTrialsInStore(store)`, saves via `saveKeyStore(store)` if `migrated > 0`, and returns `store` before checking `store.freeTrials[\`${trialPlan}:s1:${hash}\`]`.
   - Inside `provisionApiKey(customerId, opts)` (already under `withKeyStoreLock`), after the `fulfilledOrderIds` early return and only when `trialHash` is truthy (`trialKey = \`${opts.freeTrial}:s1:${trialHash}\``), if `hasLegacyFreeTrialKeys(store.freeTrials)` is true and `resolveBackfillFileSignature() !== noOpBackfillSignature`, execute `backfillLegacyFreeTrialsInStore(store)` and **persist immediately via `saveKeyStore(store)` if `migrated > 0` before looking up or mutating `store.freeTrials[trialKey]` in memory**. Persisting before mutating `store.freeTrials[trialKey]` guarantees both: (a) a repeat-trial refusal (`reason: 'trial_already_used'`) persists the migrated `s1` keys, and (b) existing downstream early returns in `provisionApiKey` when `canceledSubscription` (subscription already marked canceled in `store.canceledSubscriptions`) or `blockedByCustomerRevocation` (prior customer revocation in `store.customerRevocations`) prevents key issuance never persist an unissued `freeTrials` entry for the new order. When writing `trialKey`, also normalize `store.freeTrials` with a plain-object guard so corrupt non-object values are safely replaced.
   - Resolution within `backfillLegacyFreeTrialsInStore(store)`:
     - Guard `store.freeTrials` with a plain-object type check (normalize malformed `freeTrials` to `{}` only if needed).
     - Build lookup maps (`buildLegacyTrialEmailMaps(store)`) once per pass:
       1. `emailBySessionId`: scan `loadJsonlRecords(CONFIG.TRIAL_EMAIL_LEDGER_PATH, resolveLegacyBillingPath('trial-emails.jsonl'))` using `normalizeText(row.sessionId)` and `normalizeEmail(row.customerEmail) || normalizeEmail(row.email)` (ignoring whitespace/malformed/null rows and regardless of row `status`, since `skipped`/`failed` rows carry valid checkout emails); only record non-null normalized emails (`!map.has(sid)`), never overwriting valid emails with null/empty rows.
       2. `emailByOrderId`: scan `Object.values(store.keys || {})` for entries whose `fulfilledOrderIds` includes an `orderId` and `normalizeEmail(meta.customerEmail)` is non-null, preferring active keys when both active and disabled/rotated keys hold non-null emails for that `orderId` (so rotated disabled keys holding `fulfilledOrderIds` still resolve when active keys lack the email).
     - Memoize `canonicalHashCache = new Map()` (`email -> trialEmailHash(email)`) per pass so duplicate emails incur `scryptSync` only once.
     - For each legacy `[oldKey, record]` entry:
       - Resolve `email = orderId ? (emailBySessionId.get(orderId) || emailByOrderId.get(orderId) || '') : ''` (`trial-emails.jsonl` takes priority because `provisionApiKey` preserves an existing customer key's older `customerEmail`, which can differ from the trial email).
       - If resolved and `hash` from `canonicalHashCache` is non-empty, compute `s1Key = \`${plan}:s1:${hash}\``.
       - **Collision handling (`pickEarlierTrialRecord`):** If `store.freeTrials[s1Key]` already exists, preserve whichever record has a valid `orderId` and the earlier valid timestamp (`!existing?.orderId || (record?.orderId && Number.isFinite(recTs) && (!Number.isFinite(extTs) || recTs < extTs))`), then delete `store.freeTrials[oldKey]` and increment `migrated`. (Prevents a newer collision or missing-orderId placeholder from discarding an earlier `orderId` needed if the original order replays after rotation/deactivation.)
       - If no address is found, leave `store.freeTrials[oldKey]` intact and increment `unresolved`.
     - If `migrated > 0 || unresolved > 0`, log counts only (`console.warn(\`[billing] freeTrials backfill: migrated=\${migrated}, unresolved=\${unresolved}\`)`), never logging email addresses or order IDs.

5. **Original-order replay safety:**
   - Active original orders return at the `fulfilledOrderIds` early return before trial checks.
   - Ended/deactivated original orders falling through `provisionCheckoutKey` to `isRepeatTrialOrder` see `used.orderId === orderId` in the migrated `${plan}:s1:${hash}` record (or receive their key if not yet fulfilled, since `used.orderId !== orderId` is false).

## Alternatives

- **Plain revert to `scryptSync` only:** Drops repeat-trial enforcement for all `<plan>:<sha256>` records created since `#7126` merged. Rejected.
- **Keep runtime SHA-256 fallback and dismiss CodeQL `#732`:** Violates ThumbGate's zero-dismissal security policy. Rejected.
- **Re-key unresolvable records to `<plan>:u1:<sha256>`:** Mutates unresolvable record keys in `api-keys.json` when requirement specifies keeping unresolvable records intact; `noOpBackfillSignature` achieves zero steady-state churn without mutating unresolved keys.
- **Read `store.keys` before `trial-emails.jsonl`:** Fails when an existing customer starts a trial under a second email because `store.keys` keeps the original `customerEmail`. Rejected.

## Risks & Mitigations

- **Static domain-separated scrypt salt (`'thumbgate-trial-email-v1'`):** `freeTrials` keys require deterministic O(1) dictionary lookup on checkout rather than per-record random salts (`O(N)` scrypt scans inside `withKeyStoreLock`). Domain separation + scrypt work factor protects canonicalized hashes against fast offline dictionary cracking while keeping lookup O(1).
- **Synchronous `scryptSync` CPU inside `withKeyStoreLock`:** `#7126` merged within 24 hours with low trial volume, and pass-level email memoization limits `scryptSync` (~25–60 ms/email) to one invocation per unique resolved email. Once migrated (`migrated > 0`), future calls never enter `backfillLegacyFreeTrialsInStore`.
- **Key-store read/write path asymmetry:** `loadKeyStore()` reads `resolveKeyStoreReadPath()` while `saveKeyStore()` writes `CONFIG.API_KEYS_PATH`, promoting a legacy-path store to `CONFIG.API_KEYS_PATH` on first migration (`migrated > 0`), matching every existing mutator (`provisionApiKey`, `rotateApiKey`, `disableCustomerKeys`).

## Files

- `scripts/billing.js`
- `tests/free-trial-limit.test.js`

## Detailed Implementation Plan

1. **`scripts/billing.js`:**
   - Update `trialEmailHash(rawEmail = '')` to `scryptSync` only.
   - Add `parseLegacyTrialKey`, `hasLegacyFreeTrialKeys`, `resolveBackfillFileSignature`, `buildLegacyTrialEmailMaps`, `pickEarlierTrialRecord`, `backfillLegacyFreeTrialsInStore`, and `backfillLegacyFreeTrials`.
   - Update `isRepeatTrialOrder` to short-circuit `THUMBGATE_TRIAL_LIMIT === '0'` / empty hash before reading the store, trigger `backfillLegacyFreeTrials()` only when `hasLegacyFreeTrialKeys` is true and signature is not cached, and look up `${trialPlan}:s1:${hash}`.
   - Update `provisionApiKey` inside `withKeyStoreLock` to backfill and persist (`if (backfill.migrated > 0) saveKeyStore(store)`) before looking up or mutating `${opts.freeTrial}:s1:${trialHash}`.
2. **`tests/free-trial-limit.test.js`:**
   - Replace `createHash('sha256')` email calls with precomputed hex test fixtures so no email SHA-256 remains in the file.
   - Cover all scenarios:
     1. Seeded `<plan>:<sha256>` record + license key with `fulfilledOrderIds` migrates to `<plan>:s1:<scrypt>`, removes `<plan>:<sha256>`, blocks a repeat order (`Legacy+new@acme.io`), allows original order replay (both active and inactive/ended original keys), and is idempotent on repeat calls.
     2. `trial-emails.jsonl` `sessionId` address wins over a different `customerEmail` on an existing license key in `store.keys`, including legacy ledger path and rotated keys holding `fulfilledOrderIds`.
     3. Concurrent webhook + status-page calls (`Promise.all`) starting from an unmigrated legacy record both refuse cleanly.
     4. Refused `provisionApiKey` (`trial_already_used`) still persists migrated `s1` keys to disk.
     5. Collision between existing `<plan>:s1:<scrypt>` and `<plan>:<sha256>` preserves the earlier trial record.
     6. Unresolvable legacy record is kept untouched, logged by count only (zero email addresses), and repeated calls over unchanged files emit no duplicate logs and perform no extra backfill writes — while appending a new `trial-emails.jsonl` row later invalidates `noOpBackfillSignature` and migrates it.
     7. Early return on `canceledSubscription || blockedByCustomerRevocation` persists migrated `s1` keys without persisting the refused new `trialKey`, and `failed`/`skipped`/empty ledger rows do not shadow valid emails in `emailBySessionId`.

<!-- design-review
verdict: GO
doc_sha256: 4051eb1830c64e783502b3023b3f7d95c1d498c6f55e2b4b11cd6f927cacde12
author_run: c8cbfc9b-a510-4e90-9bb1-2924d1c40101
stamped_at: 2026-12-29T17:25:53Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-29-trial-hash-backfill/comprehension.md
report_sha256 comprehension: 3e481ce7256f9d77d2983d1275b79de1e47033c3099038f8896f1a94d04352bf
review adversarial: docs/designs/reviews/2026-12-29-trial-hash-backfill/adversarial.md
report_sha256 adversarial: b9b32aeb84667a64ba8dd941ad802644a71cfdc09ac070ff9862619a10829b89
review readiness: docs/designs/reviews/2026-12-29-trial-hash-backfill/readiness.md
report_sha256 readiness: a288631db67303822571d0fbc567ed144db04fefd687d3f5b43ce35e0b371981
-->
