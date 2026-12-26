# Concepts Brief: Ship gate draft and hold pre-merge guard

*   **Date:** 2026-12-26
*   **Context:** Diagnosed on open PR #6957 (`claude/post-graphics-1224`), where `ship-gate` run `51821945640` failed in the `merge` job (`GraphQL: Pull Request is still a draft (mergePullRequest)`).

## Agreed Scope & Assumptions (Autonomous Session)

1. **Observed failure:** At `2026-12-25T17:28:17Z`, removing `do-not-merge` on PR #6957 triggered `ship-gate`. At `17:28:44Z`, `policy` evaluated the non-draft PR as `verdict=auto` and added `routine`. At `17:29:21Z`, while `test` was running, PR #6957 was converted to draft. Because `.github/workflows/ship-gate.yml` did not listen to `converted_to_draft`, the in-progress run continued into `merge` (`17:30:33Z`), which checked only `reviewThreads` and called `gh pr merge`, crashing with exit code 1 (`Pull Request is still a draft`) and leaving a red check on the draft PR.
2. **Design constraints:**
   - Do not add any new GitHub Actions workflow.
   - Preserve the existing security invariant: `.github/workflows/ship-gate.yml` reads policy and scripts exclusively from `main` (`ref: main`).
   - Do not weaken any branch protection, review-thread check, or `ownerReview`/`hold` label check.
   - Read label names (`do-not-merge`, `igor-review`) from `config/ship-policy.json`, never hardcoded separately in YAML.
   - Fail closed on malformed/incomplete GraphQL pre-merge state (do not merge if state cannot be parsed or if `isDraft`, `state`, or `labels` cannot be verified).
   - Distinguish intentional holds (`draft`, `closed/merged`, `do-not-merge`, `igor-review`, `head moved`) — which exit 0 cleanly WITHOUT adding `needs-fix` — from actionable blockers (`open review threads`, red/pending checks) — which keep the existing `needs-fix` label behavior.
3. **Out of scope:**
   - Changing `config/ship-policy.json` schema or adding new labels.
   - Altering branch protection or rulesets.
   - Auto-marking draft PRs ready or auto-merging draft PRs.
