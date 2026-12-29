---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-29-trial-hash-backfill.md
doc_sha256: 4051eb1830c64e783502b3023b3f7d95c1d498c6f55e2b4b11cd6f927cacde12
reviewer_run: d7ac8bcc-cd8b-4973-aa0e-7a165be6c089
verdict: GO
blockers: 0
---

## Implementation Readiness Audit (`egm-implementation-readiness`) — `docs/designs/2026-12-29-trial-hash-backfill.md`

### Summary
Reviewed `docs/designs/2026-12-29-trial-hash-backfill.md` against `implementation-readiness-standard.md`, `docs/designs/reviews/2026-12-29-trial-hash-backfill/adversarial.md`, `scripts/billing.js`, and `tests/free-trial-limit.test.js`.

All R1/R2 Blockers and Majors from `adversarial.md` are resolved in the final design document:
- **Zero-churn unresolved caching (`noOpBackfillSignature`)**: Captures `resolveBackfillFileSignature()` (including target paths across `resolveKeyStoreReadPath()` and `resolveJsonlReadPaths(CONFIG.TRIAL_EMAIL_LEDGER_PATH, resolveLegacyBillingPath('trial-emails.jsonl'))`) before `loadJsonlRecords` inside `withKeyStoreLock`, re-checks inside `withKeyStoreLock` in `backfillLegacyFreeTrials()`, sets `noOpBackfillSignature` only when `migrated === 0 && unresolved > 0`, resets on `migrated > 0 || unresolved === 0`, and exposes `_resetTrialBackfillCache()` for test isolation.
- **Collision & replay preservation (`pickEarlierTrialRecord`)**: Preserves valid earlier `orderId` records for original-order replay.
- **Save-ordering & lock/CPU/type guards**: `isRepeatTrialOrder` short-circuits `THUMBGATE_TRIAL_LIMIT === '0'` and empty `trialEmailHash` before `loadKeyStore()`; `provisionApiKey` backfills after the `fulfilledOrderIds` early return and persists `if (migrated > 0) saveKeyStore(store)` before mutating `store.freeTrials[trialKey]` in memory (protecting `trial_already_used` and `canceledSubscription || blockedByCustomerRevocation || blockedByLegacyCancellation` early returns); `canonicalHashCache` memoizes `scryptSync` per unique email per pass; plain-object guards cover `hasLegacyFreeTrialKeys`, `backfillLegacyFreeTrialsInStore`, and new `trialKey` writes.
- **Target Scope & Test Plan**: Exact file boundary (`scripts/billing.js`, `tests/free-trial-limit.test.js`) and 7 concrete test scenarios covering migration, ledger precedence, rotated/disabled keys, concurrency, refusal persistence, collisions, unresolved zero-churn + later invalidation, and cancellation early returns.

### Findings (0 Blockers, 0 Majors, 4 Nits)

1. **Nit** (`docs/designs/2026-12-29-trial-hash-backfill.md:27` vs `scripts/billing.js:496-500`): `normalizeText` returns `text || null` (both `null` and `''` act as falsy in all proposed callers).
2. **Nit** (`docs/designs/2026-12-29-trial-hash-backfill.md:37` `resolveBackfillFileSignature`): Wrap `fs.statSync(target)` in `try/catch` returning `${target}:missing`.
3. **Nit** (`docs/designs/2026-12-29-trial-hash-backfill.md:37, 81`): Include `_resetTrialBackfillCache` in `scripts/billing.js` exports and `tests/free-trial-limit.test.js` `beforeEach`.
4. **Nit** (`tests/free-trial-limit.test.js:137, 143-154`): Use precomputed hex fixtures with zero `createHash('sha256')` calls on email strings, updating line 143 to seed a license key with `fulfilledOrderIds` and covering unresolvable `keys: {}` separately.

VERDICT: GO
