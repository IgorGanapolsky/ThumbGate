---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-16-wire-observed-failure-pretool.md
doc_sha256: cf361f86e4c4c7d529146de00e6bdc250037d478b39b90032f02c6f6c8ba6924
reviewer_run: b6adf1d4-b437-4cbe-b674-b7dcea81cbe8
verdict: GO
blockers: 0
---

## Design Critique (`egm-design`)

Audited `docs/designs/2026-12-16-wire-observed-failure-pretool.md` against `feature-spec-standard.md` and linked implementation (`scripts/hook-pre-tool-use.js`, `scripts/observed-failure-learner.js`, `scripts/self-improve.js`).

### Verified Core Invariants
- Two-phase `dryRun: true` evaluation before `finalizeFinancialAuthorization()` and idempotent `commit()` after authorization and `!pendingAsk` preserve fail-closed economic checks and avoid consuming single-use reservations on observed-failure denies.
- Prefixing `[GATE:observed-failure] ` guarantees accurate `block-log` attribution.
- Denied retries return `commit: noop` (no `reminders` increment or `taught` self-defeat); post-execution `taught` retirement waits until a subsequent call after all 5 prior reminded executions completed with `recurredAfterGate === 0`.
- `record()` clears `pendingPreReminderSession` and removes `sid` from `remindedSessions` on success; `sessionOf()` aligns `conversation_id` across PreToolUse and PostToolUseFailure.
- `readStore()` seeds monotonic `store.totals` from all legacy patterns before any TTL/LRU sweep; `isExpired()` is enforced on read in `evaluate()` and `summarize()`.

### Findings & Resolutions

1. **Major — `noteForFailure()` on overridden (`# thumbgate:proceed`) failing commands:** Check `PROCEED_MARK.test(commandOf(payload))` after `record()` in `noteForFailure()` so an overridden failure does not also increment `reminders` or emit a duplicate reminder. **Resolved** in final commit.
2. **Major — `retire()` did not reset `p.overrides`:** Reset `p.overrides = 0` inside `retire()` so re-promoted gates start a clean override cycle. **Resolved** in final commit.
3. **Major — `sid === 'unknown'` Pre+Post deduplication exception:** Documented explicitly under `## Accepted trade-offs` in the final design doc.
4. **Major — Peer `gate-check` / native host permission prompt rejection after Phase 2 `commit()`:** Documented explicitly under `## Accepted trade-offs` in the final design doc as an inherent constraint of independent PreToolUse hooks.
5. **Nits — Concurrent scalar marker, `redactSecrets(p.key)` + quote/BiDi stripping, `Number.isFinite()` guards:** `redactSecrets(p.key)`, quote/BiDi sanitization, and `Number.isFinite()` applied in final commit; concurrent marker noted under lock-free concurrency trade-off.

VERDICT: GO
