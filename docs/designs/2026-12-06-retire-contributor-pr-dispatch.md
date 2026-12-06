# Retire the contributor dispatch workflow

## Problem

GitHub's public-repository Actions policy rejects the legacy workflow's `pull_request_target` trigger before evaluating its job condition. This produces startup failures even for same-repository and draft PRs. The [failed run on PR #5723](https://github.com/IgorGanapolsky/ThumbGate/actions/runs/47678683843) records the policy error and started zero jobs.

## Plan

Delete the legacy workflow and update references in active comments. The hourly Stale PR Steward already dispatches the default-branch ship gate for open, non-draft fork PRs whose authors appear in `config/ship-policy.json` under `autoMerge.trustedForkAuthors.authors` ([PR #5663](https://github.com/IgorGanapolsky/ThumbGate/pull/5663)). The steward lists eligible PRs across base branches. The existing ship gate evaluates the base, path, size, tests, check rollup, owner controls and review threads before merging. The deletion leaves those rules and the steward's dispatch commands in place.

## Alternatives

Retaining a disabled workflow requires a repository setting and leaves obsolete code that can be re-enabled. Re-enabling the blocked event would weaken the repository's security policy and duplicate the steward's dispatch. Changing the legacy job condition cannot prevent a failure that occurs before job evaluation.

## Accepted trade-offs

The existing steward runs hourly. A delayed or failed run, an earlier step failure, or the 1,000-PR listing limit can delay dispatch. An authorized maintainer can use the existing ship gate's workflow dispatch for an individual PR using its number. Routine-labeled trusted forks can match both steward loops. Both dispatches use the ship gate's current concurrency controls. A control-label event still re-evaluates through the ship gate, and the next stewardship run can dispatch an eligible fork again. Historical failures remain on older PR heads and can still appear in their check rollups.

## Files

- `.github/workflows/contributor-pr-dispatch.yml` — delete the obsolete workflow.
- `.github/workflows/ship-gate.yml` — update comments about the trusted-fork dispatch source.
- `.github/workflows/pr-stale-sweeper.yml` — update the comment describing its current role.
- `config/ship-policy.json` — update the trusted-fork dispatch comment.

The design-review policy continues to classify the deleted path so a future reintroduction receives review.

## Detailed Implementation Plan

1. Check the published main rules and repository policy for legacy check dependencies. Check live classic branch protection when authenticated access is available. Confirm the legacy run created zero job checks.
2. Complete the design reviews before deleting the workflow and updating the three comments. Commit the design and review reports with the change and include its GO stamp and Design-Doc reference.
3. Run `node --test tests/ship-policy.test.js tests/design-review-gate.test.js` and verify the design with `node scripts/design-review-gate.js verify docs/designs/2026-12-06-retire-contributor-pr-dispatch.md`. Confirm the steward still filters for open, non-draft forks and trusted authors.
4. Open a draft PR against main. After it lands, inspect fresh PR activity for the absence of new legacy startup failures and verify that a future eligible fork PR receives a write-token ship-gate run after the steward runs. An eligible fork is required to verify that path end to end.
