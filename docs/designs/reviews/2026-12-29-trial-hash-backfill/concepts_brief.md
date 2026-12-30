# Concepts Brief: Legacy Trial Hash Backfill (s1 scrypt)

- **Context:** PR #7158 replaces SHA-256 with `scryptSync` in `trialEmailHash` to resolve CodeQL #724. Keeping an in-process SHA-256 lookup fallback re-triggered CodeQL #732 (`js/insufficient-password-hash`). Dropping the fallback without backfill drops repeat-trial blocks for `#7126` records already in production `api-keys.json`.
- **Assumptions:** Resolved from repository state (`scripts/billing.js`, `docs/designs/2026-12-28-one-free-trial-per-email.md`, `tests/free-trial-limit.test.js`) and Instinct's 11:30 AM ET review specification in `#agent-cockpit`:
  1. New records are keyed as `<plan>:s1:<scrypt>` where `scrypt` is `crypto.scryptSync(address, 'thumbgate-trial-email-v1', 32).toString('hex')`.
  2. Pre-s1 records are `<plan>:<sha256>` (`64` hex chars after `<plan>:` with no `:s1:` segment).
  3. Backfill runs under `withKeyStoreLock`, idempotently, before any `freeTrials` lookup.
  4. Lookup order by `orderId`: trial email log (`CONFIG.TRIAL_EMAIL_LEDGER_PATH`, `row.sessionId === orderId`) first, then `store.keys` (`meta.fulfilledOrderIds.includes(orderId)`). Log first because an existing customer key keeps its original `customerEmail`, which can differ from the trial address.
  5. Records with no address found are kept and counted; log counts only, never addresses.
  6. Replaying the original order still gets its key; a repeat order after backfill is refused.
