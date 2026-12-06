# Retire the contributor dispatch workflow

## Problem

GitHub's public-repository Actions policy blocks the legacy contributor dispatch workflow before its job condition can skip same-repository and draft PRs. This produces repeated startup failures, including on [PR #5723](https://github.com/IgorGanapolsky/ThumbGate/actions/runs/47678683843).

## Plan

Remove the legacy workflow. The hourly Stale PR Steward already dispatches the ship gate for open, non-draft fork PRs by trusted authors ([PR #5663](https://github.com/IgorGanapolsky/ThumbGate/pull/5663)). Its dispatch runs from the default branch with the same ship gate policy and review requirements. GitHub retains historical runs.

## Alternatives

Re-enabling the blocked trigger would change the repository's security policy and duplicate the steward's dispatch. Changing a condition inside the workflow cannot prevent a startup failure that occurs before any job starts.

## Files

- `.github/workflows/contributor-pr-dispatch.yml` — delete the obsolete workflow.
- `.github/workflows/ship-gate.yml` — update comments about the trusted-fork dispatch source.
- `.github/workflows/pr-stale-sweeper.yml` — update the comment to describe its current role.
- `config/ship-policy.json` — update the trusted-fork dispatch comment.

## Detailed Implementation Plan

1. Verify that no required check names or code paths rely on the legacy workflow.
2. Delete the workflow and update references in active configuration comments.
3. Run the existing ship-policy and design-review tests. Confirm that the steward retains its trusted-author, open, non-draft and fork filters.
4. Open a separate draft PR against main. After removal lands, inspect fresh PR activity for new startup failures. Historical failures on existing heads may still appear.
