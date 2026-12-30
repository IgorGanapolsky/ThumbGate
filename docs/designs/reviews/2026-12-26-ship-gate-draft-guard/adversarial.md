---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-26-ship-gate-draft-guard.md
doc_sha256: ddb38868eaa7ac0549db521dd61e7c1e2f1bbab27ff0b2d65f718150f151c3ee
reviewer_run: 0662d17a9a860061287456b1d6b13b87
verdict: GO
blockers: 0
---

## Summary

Independent fresh Adversarial Design Critic Goldfish review (Round 4, following Rounds 1–3 `1cb9a4d2c1d1c97ca56f98b9b896eca3`, `b6916cafbe49bf912d64b9ac18e341b6`, and `81d168696f92e6a4b541db05571e4efc`, all blockers resolved in commits `055f423`, `8a97cd1`, and `1c7cbc5`). Reviewer read the persona (`vendor/elephant-goldfish-model/agents/design_critic.md`), standard (`feature-spec-standard.md`), `docs/designs/2026-12-26-ship-gate-draft-guard.md` at `ddb38868eaa7`, and linked code (`.github/workflows/ship-gate.yml`, `scripts/ship-policy.js`, `config/ship-policy.json`, `tests/ship-policy.test.js`). Verdict: **GO (0 Blockers, 3 Major, 2 Nit)**.

## Findings & Resolution

### Major

1. **Undocumented hourly Stale PR Steward re-run loop on owner `CHANGES_REQUESTED`:** Because `evaluatePr` does not check `CHANGES_REQUESTED`, a routine PR without `do-not-merge`/`igor-review` retains `routine` after owner `CHANGES_REQUESTED` and re-runs hourly on the steward (failing safe via `pre-merge-check` skip).
   - **Resolution:** Documented explicitly under `## Accepted trade-offs`, tracking alignment of `fetchPr`/`evaluatePr` with `latestOpinionatedReviews` as a scoped follow-up.
2. **Malformed non-object `options.policy` silently falls back to `DEFAULT_POLICY_PATH`:** Only call `loadPolicy()` when `options.policy === undefined`, and validate `isPlainObject(policy)` unconditionally afterward, returning `action: 'error'` (`Malformed ship policy.`) otherwise.
   - **Resolution:** Updated `evaluatePreMerge` specification and Phase 1 / Phase 3 tests in Revision 5.
3. **Undocumented divergence between `evaluatePr` and `evaluatePreMerge` on owner-approved non-`main` PRs:** `evaluatePr` allows `ownerApprovedHead` to override `pr.base !== policy.base`, whereas `evaluatePreMerge` refuses to auto-merge non-`main` PRs under `main`'s policy.
   - **Resolution:** Documented explicitly under `## Accepted trade-offs`, tracking making non-`main` base non-overridable in `evaluatePr` as a follow-up.

### Nit

1. **`sanitizeReason` coverage and empty/invalid `pr.state`:** Applied `sanitizeReason` to every emitted `reason` in `evaluatePreMerge`, and restricted `pr.state` to `['OPEN', 'CLOSED', 'MERGED']` (failing closed with `action: 'error'` on empty or unknown states).
2. **Shell robustness, single Node invocation, boolean-flag & `maxPages` validation:** Switched `check_pre_merge()` to explicit `if ... then ... fi` and a single stdin-fed `node -e` process reading two lines into `pm_action`/`pm_reason`; tightened CLI validation (`--require-owner-approval` must be `undefined` or `true`, reject extra positional args); validated `Number.isInteger(maxPages) && maxPages >= 1` in `fetchPreMergeState`.
