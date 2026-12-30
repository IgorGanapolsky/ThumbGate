---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-29-trial-hash-backfill.md
doc_sha256: 79c7156197ab14417c2bddeea30c7fcead7c625c15fd8fb3d4c116610b9c1a6d
reviewer_run: d4ffc1f2-80e5-47bd-8551-b2ead50e6264
verdict: GO
blockers: 0
---

### What this proposes

To clear CodeQL alerts `#724` and `#732` (`js/insufficient-password-hash` on `scripts/billing.js`) under ThumbGate's zero-dismissal security policy without dropping active repeat-trial enforcement, this design removes all `crypto.createHash('sha256')` email hashing from `scripts/billing.js` and switches `trialEmailHash` exclusively to `crypto.scryptSync` with static salt `'thumbgate-trial-email-v1'`, versioning keys in `store.freeTrials` as `<plan>:s1:<scrypt>`. When `THUMBGATE_TRIAL_LIMIT !== '0'` and legacy `<plan>:<sha256>` keys exist, `isRepeatTrialOrder` and `provisionApiKey` run an idempotent, lock-guarded backfill (`backfillLegacyFreeTrialsInStore`) that resolves each legacy record's `orderId` to an email—checking `trial-emails.jsonl` by `sessionId` first and `store.keys` `fulfilledOrderIds` second—re-hashes it to `<plan>:s1:<scrypt>`, retains the earlier timestamped record on collision, and deletes the legacy key. Unresolvable legacy keys remain untouched in `store.freeTrials` with count-only warning logs and an in-process file-stat signature cache (`noOpBackfillSignature`) to avoid repeated lock, ledger-read, and log churn over unchanged files, while preserving original-order replay.

### How the existing system works, per this document

Per this document, ThumbGate persists API key metadata (`store.keys`, mapping API keys to `{ customerId, customerEmail, active, fulfilledOrderIds, ... }`) and free-trial usage records (`store.freeTrials`, mapping trial-limit keys to `{ orderId, at }`, where `orderId` is a Stripe Checkout Session ID `cs_...`) in a JSON key store (`api-keys.json`) read from `resolveKeyStoreReadPath()` via `loadKeyStore()` and atomically written to `CONFIG.API_KEYS_PATH` via `saveKeyStore()` under directory lock `withKeyStoreLock`. A separate JSONL ledger (`trial-emails.jsonl`, read via `loadJsonlRecords`) stores `{ sessionId, customerEmail, email?, status, ... }` rows. During checkout/provisioning, `trialEmailHash` canonicalizes email addresses (lowercasing, trimming, stripping `+tag` subaddressing, and normalizing `gmail.com`/`googlemail.com` dots and domain), and both `isRepeatTrialOrder` (pre-refusal check on ended/replayed checkout keys) and `provisionApiKey` (lock-guarded key issuance returning `reason: 'trial_already_used'` on repeat) check `store.freeTrials` for `'pro'` or `'team'` plans. Following PR `#7126` and PR `#7158`, `store.freeTrials` still holds legacy `<plan>:<sha256>` keys and `trialEmailHash` retains a `{ legacy: true }` SHA-256 fallback, causing CodeQL `#732`.

### Findings (R2, 0 Blockers)

1. **Major** (`provisionCheckoutKey`, `isRepeatTrialOrder`, `canceledSubscription || blockedByCustomerRevocation`, `trialKey`): Resolved in final doc revision by defining `provisionCheckoutKey`, explicit `used.orderId !== orderId` repeat predicates, `THUMBGATE_TRIAL_LIMIT`, `normalizeText`, `trialKey`, and `canceledSubscription` / `blockedByCustomerRevocation`.
2. **Major** (`noOpBackfillSignature` vs `withKeyStoreLock` in `provisionApiKey`, cache reset & `resolveBackfillFileSignature` mapping): Resolved in final doc revision by separating `isRepeatTrialOrder` (`withKeyStoreLock` skip) from `provisionApiKey` (skips `backfillLegacyFreeTrialsInStore`, `loadJsonlRecords`, and logs), explicitly resetting `noOpBackfillSignature = null` on `migrated > 0` or `unresolved === 0`, and naming `resolveBackfillFileSignature`.
3. **Nit** (`THUMBGATE_TRIAL_LIMIT`, `resolveJsonlReadPaths`): Resolved in final doc revision.
4. **Nit** (`trial-emails.jsonl` `status` / `email?`, `normalizeText`, `legacy-path store`, helper naming alignment): Resolved in final doc revision.

VERDICT: GO
