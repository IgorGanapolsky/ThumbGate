# Retire the contributor dispatch workflow

## Problem

GitHub's public-repository Actions policy rejects the legacy workflow's `pull_request_target` trigger before evaluating its job condition. This produces startup failures even for same-repository and draft PRs. The [failed run on PR #5723](https://github.com/IgorGanapolsky/ThumbGate/actions/runs/47678683843) records the policy error and started zero jobs.

## Plan

Delete the legacy workflow and update references in active comments. The hourly Stale PR Steward already dispatches the default-branch ship gate for open, non-draft fork PRs whose authors appear in `config/ship-policy.json` under `autoMerge.trustedForkAuthors.authors` ([PR #5663](https://github.com/IgorGanapolsky/ThumbGate/pull/5663)). The steward lists eligible PRs across base branches. The existing ship gate evaluates the base, path, size, tests, check rollup, owner controls and review threads before merging. The deletion leaves those rules and the steward's dispatch commands in place. The existing dispatched ship gate evaluates policy from trusted main, and its test job checks out the fork head under the workflow's existing permissions.

## Alternatives

Retaining a disabled workflow requires a repository setting and leaves obsolete code that can be re-enabled. Re-enabling the blocked event would weaken the repository's security policy and duplicate the steward's dispatch. Changing the legacy job condition cannot prevent a failure that occurs before job evaluation.

## Accepted trade-offs

The existing steward runs hourly. A delayed or failed run, an earlier step failure, or the 1,000-PR listing limit can delay dispatch. An authorized maintainer can use the existing ship gate's workflow dispatch for an individual PR using its number. Trusted forks with the `routine` label can match both the trusted-fork loop and the separate loop that reruns the gate for open PRs carrying that label. Both dispatches use the ship gate's current concurrency controls. A control-label event still re-evaluates through the ship gate, and the next stewardship run can dispatch an eligible fork again. Historical failures remain on older PR heads and may keep those rollups red.

## Files

- `.github/workflows/contributor-pr-dispatch.yml` — delete the obsolete workflow.
- `.github/workflows/ship-gate.yml` — update comments about the trusted-fork dispatch source.
- `.github/workflows/pr-stale-sweeper.yml` — update the comment describing its current role.
- `config/ship-policy.json` — update the trusted-fork dispatch comment.

The design-review policy continues to classify the deleted path so a future reintroduction receives review.

## Detailed Implementation Plan

1. Inspect the GitHub REST `rules/branches/main` endpoint, `config/main-branch-ruleset.json` and `config/ship-policy.json` for references to `contributor-pr-dispatch` or its `dispatch` job. Check live classic branch protection when authenticated access is available. Confirm the legacy run created zero job checks.
2. Complete the design reviews before deleting the workflow and updating the three comments. Commit the design and review reports with the change and include its GO stamp and a `Design-Doc: docs/designs/2026-12-06-retire-contributor-pr-dispatch.md` line as required by `config/design-review-policy.json`.
3. Run `node --test tests/ship-policy.test.js tests/design-review-gate.test.js` and verify the design with `node scripts/design-review-gate.js verify docs/designs/2026-12-06-retire-contributor-pr-dispatch.md`. Confirm the steward still filters for open, non-draft forks and trusted authors.
4. Open a draft PR against main. After it lands, inspect a new PR head for the absence of a legacy run. For an eligible fork, confirm the trusted-fork step in the steward run lists or dispatches that PR and that a corresponding `workflow_dispatch` ship-gate run targets its PR number and evaluates policy. An eligible fork is required to verify that path end to end.

<!-- design-review
verdict: GO
doc_sha256: 51e1aa2d9466d7d2ca6962433cfa1392e882546b51554be50c778caa9e009e29
author_run: 8c11b9de-ecce-4ed7-91e4-cb0f4a76d36c
stamped_at: 2026-12-06T23:04:33Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-06-retire-contributor-pr-dispatch/comprehension.md
report_sha256 comprehension: 6023e8476cdd4ab9221d44b0046f900569f858e2bc1b35b5dca7295fc026ab28
review adversarial: docs/designs/reviews/2026-12-06-retire-contributor-pr-dispatch/adversarial.md
report_sha256 adversarial: f8603ad808de267bf33c26ce70841b6693af4640b52c79956f6523165e15895d
review readiness: docs/designs/reviews/2026-12-06-retire-contributor-pr-dispatch/readiness.md
report_sha256 readiness: bbb6fe31188f839553894dab8b7e20c0390d035992b44819455bb3dfdf1a6890
-->
