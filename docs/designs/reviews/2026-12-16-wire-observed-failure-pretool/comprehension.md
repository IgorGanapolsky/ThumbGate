---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-16-wire-observed-failure-pretool.md
doc_sha256: f5c83a7f5ef648b7148722cae44c737e33e39cbec63b85a2bf0dd82e31b0e519
reviewer_run: 01ec0c7b-f935-43d7-86cc-21df60bd5648
verdict: GO
blockers: 0
---

## What this proposes

This document proposes wiring ThumbGate's existing observed-failure learner (`scripts/observed-failure-learner.js`) into the `PreToolUse` hook (`scripts/hook-pre-tool-use.js`) so that agents see reminders—and optional same-session retry blocks when `THUMBGATE_OBSERVED_FAILURE_BLOCK` is enabled—*before* executing a repeatedly failing Bash command rather than only after it fails again. To preserve financial-control and ask-prompt invariants, `evaluate()` gains a read-only `dryRun: true` mode that returns a deferred `commit()` callback: Phase 1 evaluates and handles opt-in denials before `finalizeFinancialAuthorization()`, while Phase 2 commits state and merges reminder context only after authorization succeeds and no `pendingAsk` is active. The proposal also fixes several learner edge cases (60-day TTL checks on read, `'unknown'` session guards, preventing denied retries from retiring gates as `taught`, deduplicating PreToolUse and PostToolUseFailure reminders, and sanitizing untrusted error output) and adds lifetime `healed`/`taught` counters surfaced by `thumbgate improve` (`scripts/self-improve.js`).

## Findings & Resolutions

1. **Major — `evaluate()`, `commit()`, and `noteForFailure()` contracts:** Action precedence (`# thumbgate:proceed` vs `repeat && blockOn`), `live` exact-key re-read in `commit()`, `record()` execution inside `noteForFailure()`, and `'unknown'` guard for `pendingPreReminderSession` were underspecified. **Resolved** in commit `c09c448cc`: documented explicit 5-step evaluation precedence, exact `cur.patterns[p.key]` lookup in `commit()`, `record()` running before deduplication in `noteForFailure()`, and `sid !== 'unknown'` guard on `pendingPreReminderSession`.
2. **Major — Legacy migration into `store.totals`:** Legacy pattern retirements needed seeding into `store.totals` prior to `sweep()` eviction. **Resolved** in commit `c09c448cc`: `readStore()` now seeds `store.totals` across all patterns before any TTL/LRU sweep, and `summarize()` uses the explicit `typeof === 'number'` fallback expression.
3. **Major — `gate-check` standalone vs paired setup definitions:** Clarified standalone settings vs paired `--with-gate-check` plugin setups in Alternatives #1.
4. **Nits — Minor definitions (`settingsOnlyFloor`, `vulnerability-diode`, `token-shunt`, `redactSecrets`, `pendingPreReminderSession` clear in `retire()`, `observedEval` naming):** All clarified inline in commit `c09c448cc`.

VERDICT: GO
