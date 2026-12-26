---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-26-ship-gate-draft-guard.md
doc_sha256: 4d8b758c9fce384a3737ac9f932617a13489155ea6621890b3afec9eb61fae00
reviewer_run: ae5d6f93c2daa3e269d27420416498a1
verdict: GO
blockers: 0
---

## Summary

Independent fresh Comprehension Goldfish review (Round 2, following Round 1 `301d81a1fd9778b9c4dea51807402bc7` which returned NO-GO with 1 Blocker, resolved in commit `055f423`). Reviewer read only the persona (`vendor/elephant-goldfish-model/agents/comprehension.md`) and `docs/designs/2026-12-26-ship-gate-draft-guard.md` at `4d8b758c9fce`. Verdict: **GO (0 Blockers, 3 Major, 1 Nit)**.

## Findings & Resolution

### Major

1. **Line 137 (`!r.state || r.state === 'APPROVED'`):** Every other field fails closed when missing, and `PRE_MERGE_QUERY` explicitly selects `state`, so accepting `!r.state` looked like an unexplained relaxation.
   - **Resolution:** Tightened in the final doc to require `r.state === 'APPROVED'` strictly (fail closed if `state` is missing or non-string).
2. **`fetchPreMergeState` & CLI contract (`--repo`, `execGh`, page 2+ errors):** Default `--repo` fallback, injectable `execGh` signature, and page 2+ GraphQL `errors` return shape were underspecified.
   - **Resolution:** Documented `--repo` fallback (`process.env.GITHUB_REPOSITORY || 'IgorGanapolsky/ThumbGate'`), `execGh(args)` returning stdout string (defaulting to `gh`), and returning `{ errors: page.errors }` on any page 2+ GraphQL error so `evaluatePreMerge` fails closed cleanly.
3. **Call-site consistency across `[1]`, `[2]`, `[3]` in `merge`:** Rationale for continuing into the check-wait loop on `needs-fix` at step `[1]` and consistent fail-closed `*` default across all three call sites were unclear.
   - **Resolution:** Documented why step `[1]` continues on `needs-fix` (so threads resolved during the check wait can still merge without prematurely applying `needs-fix`), and standardized all three call sites to use explicit `case "$pm_action"` with fail-closed `*` -> `::error::` + `exit 1`.

### Nit

1. **Undefined identifiers (`GH_REPO`, `MERGE_TOKEN`, `parseArgs`, `scripts/pr-size-check.js`):** Added inline explanations in `Terms` and Technical Plan item 2.
