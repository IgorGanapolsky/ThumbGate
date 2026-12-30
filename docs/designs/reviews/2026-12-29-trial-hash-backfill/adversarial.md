---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-29-trial-hash-backfill.md
doc_sha256: 79c7156197ab14417c2bddeea30c7fcead7c625c15fd8fb3d4c116610b9c1a6d
reviewer_run: 893b2244-9457-44db-b07b-7ee0ff5bcbba
verdict: GO
blockers: 0
---

## Adversarial Design Review R2 (`egm-design`) — `docs/designs/2026-12-29-trial-hash-backfill.md`

### Verification of R1 Blockers & Majors

1. **Unresolved steady-state lock/disk churn — Resolved:** `noOpBackfillSignature` tracks disk stat signatures (`ino:mtimeMs:size`) of `resolveKeyStoreReadPath()` and active `resolveJsonlReadPaths(CONFIG.TRIAL_EMAIL_LEDGER_PATH, resolveLegacyBillingPath('trial-emails.jsonl'))` paths. When a pass yields `migrated === 0 && unresolved > 0`, `isRepeatTrialOrder` and `provisionApiKey` skip backfill `withKeyStoreLock`, `loadJsonlRecords`, and warning logs while invalidating immediately when `api-keys.json` or `trial-emails.jsonl` is created, modified, or replaced (`saveKeyStore` uses `writeFileSync` + `renameSync` at `scripts/billing.js:3898-3900`, rotating `ino`).
2. **`s1Key` collision earlier-record preservation — Resolved:** `docs/designs/2026-12-29-trial-hash-backfill.md` retains the earlier valid record before deleting `oldKey`, preventing a newer collision from discarding an earlier `orderId` needed for original-order replay.
3. **Lock / CPU / type guards — Resolved:** `isRepeatTrialOrder` short-circuits `THUMBGATE_TRIAL_LIMIT === '0'` and empty `trialEmailHash` before `loadKeyStore()`, and enters `withKeyStoreLock` only when `hasLegacyFreeTrialKeys(store.freeTrials)` is true and `noOpBackfillSignature` misses. `provisionApiKey` already holds `withKeyStoreLock` and gates backfill on `opts.freeTrial`, truthy `trialHash`, and `hasLegacyFreeTrialKeys`. `canonicalHashCache` memoizes `scryptSync` per unique email per pass. `hasLegacyFreeTrialKeys` and `backfillLegacyFreeTrialsInStore` guard `store.freeTrials` with plain-object checks.
4. **Legacy ledger fallback + null-overwrite guards — Resolved:** `buildLegacyTrialEmailMaps` uses `loadJsonlRecords(CONFIG.TRIAL_EMAIL_LEDGER_PATH, resolveLegacyBillingPath('trial-emails.jsonl'))`, prioritizes `trial-emails.jsonl` over `store.keys` `fulfilledOrderIds`, records only non-null normalized emails (`!map.has(sid)`), and prefers active keys while still resolving via disabled/rotated keys when active keys lack an email.
5. **Save-ordering invariant — Resolved:** Inside `provisionApiKey`, backfill runs after the `fulfilledOrderIds` early return and persists via `saveKeyStore(store)` if `migrated > 0` before mutating `store.freeTrials[trialKey]` in memory. Both `trial_already_used` refusals and `canceledSubscription || blockedByCustomerRevocation || blockedByLegacyCancellation` early returns preserve migrated `s1` keys without persisting unissued new `freeTrials` entries.
6. **Feature-spec standard & test coverage — Resolved:** Meets `feature-spec-standard.md` and covers all backfill, replay, concurrency, persistence, collision, and no-churn scenarios.

### Remaining Findings (R2, 0 Blockers)

1. **Major** (`noOpBackfillSignature` capture timing, path binding, and test isolation): Resolved in final doc revision by capturing `resolveBackfillFileSignature()` (with target paths included) before `loadJsonlRecords` inside `withKeyStoreLock`, re-checking `resolveBackfillFileSignature() === noOpBackfillSignature` inside `withKeyStoreLock` in `backfillLegacyFreeTrials`, and calling `_resetTrialBackfillCache()` in `tests/free-trial-limit.test.js` `beforeEach`.
2. **Nit** (`normalizeEmail(row.customerEmail) || normalizeEmail(row.email)`, plain-object guard on new `trialKey` write, `!existing?.orderId` collision precedence, extra ledger/early-return tests): Resolved in final doc revision.

VERDICT: GO
