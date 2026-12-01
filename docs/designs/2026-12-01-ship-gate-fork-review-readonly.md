# Ship gate: skip write steps on read-only fork review runs

Status: retroactive design for commit 91e3d45 (#5510), which reached `main` on 2026-12-01 before a design review (issue #5516).

## Problem

`.github/workflows/ship-gate.yml` runs on `pull_request`, `pull_request_review` and `workflow_dispatch`. When the pull request comes from a fork, GitHub gives the `pull_request` and `pull_request_review` runs a read-only `GITHUB_TOKEN`, whatever the workflow's `permissions:` block asks for.

Before #5510 the workflow already skipped its write steps (sticky review comment, meaning the single PR comment the gate edits in place on each run, and labels, the `flag` job that adds `needs-fix`, and the `merge` job) for a fork's `pull_request` run. It did not skip them for a fork's `pull_request_review` run. On 2026-12-01 CodeRabbit submitted a review on contributor PR #5435 (from `jnrahme/ThumbGate`). That started a `pull_request_review` run whose "Post sticky review comment and labels" step called the GitHub API with the read-only token, got HTTP 403, and failed the `policy` job. The PR showed a red check although nothing in the contributor's change was wrong.

For trusted contributors (GitHub logins listed in `config/ship-policy.json` under `autoMerge.trustedForkAuthors.authors`), `.github/workflows/contributor-pr-dispatch.yml` starts a separate `workflow_dispatch` run of the ship gate with a write token. It fires on `pull_request_target` for `opened`, `synchronize`, `reopened`, `ready_for_review`, `labeled` and `unlabeled`, not on reviews (GitHub has no review event with a base-repository token). That dispatch run is the one meant to comment, label and merge. So the read-only run should only evaluate and test, never write.

## Goals and non-goals

- Goal: a review on a fork PR never paints the PR red with a 403.
- Non-goal: comments or labels for untrusted forks (they wait for Igor, as before).
- Non-goal: unblocking a trusted fork PR the moment a review lands (see Accepted trade-offs).
- Non-goal: Dependabot PRs (see Accepted trade-offs).

## Plan

Treat a fork's `pull_request_review` event exactly like a fork's `pull_request` event everywhere the workflow decides whether it may write.

The fork condition used today is:

```
github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository
```

It becomes:

```
(github.event_name == 'pull_request' || github.event_name == 'pull_request_review') && github.event.pull_request.head.repo.full_name != github.repository
```

`github.event.pull_request` is present on both event types, so the head-repository comparison works the same way.

The new condition is used in four places in `.github/workflows/ship-gate.yml`:

1. **Concurrency group.** The group is `ship-gate-<PR number>`, plus `-label-<run id>` for label events and `-fork-readonly` when the fork condition holds. The `-fork-readonly` suffix now also applies to fork review runs (a review event has no label, so the label test is false), so a read-only review run lands in its own group and cannot cancel (or be cancelled by) the write-token `workflow_dispatch` run in `ship-gate-<PR number>`.
2. **"Post sticky review comment and labels" step** in the `policy` job: skipped on fork review runs. The step's comment says why.
3. **`flag` job** (adds `needs-fix` on red tests): skipped on fork review runs.
4. **`merge` job**: skipped on fork review runs.

The `policy` evaluation step and the `test` job still run on fork review runs, so the check still reports whether the change passes. Same-repository PRs and `workflow_dispatch` runs are unaffected: the condition is false for them, so they comment, label, flag and merge as before.

## Alternatives

- **Drop `pull_request_review` from the triggers.** Rejected: a review on a same-repository PR (approval, or resolving threads) is what re-runs the gate so it can merge with zero open threads. Removing the trigger would stall internal PRs.
- **`pull_request_target` for reviews.** Not available: `pull_request_target` does not fire on review events. Even where it applies, it runs with a write token in the base repository's context, and testing fork code under it is the classic "pwn request" pattern.
- **A `workflow_run` follow-up job.** GitHub's recommended pattern: when the read-only fork review run finishes, a `workflow_run`-triggered job on the default branch re-dispatches the write-token ship gate for trusted authors. Deferred: it adds a workflow and run-id plumbing to close a gap of at most about an hour, which the hourly steward already closes (see Accepted trade-offs). Revisit if contributor volume grows.
- **`continue-on-error: true` on the write step.** Rejected: it would hide real 403s and other failures on same-repository runs and still leave `flag`/`merge` trying to write.
- **Check token permissions at runtime.** Rejected for this change: the event payload identifies the fork case, which is the failure seen. It would also cover Dependabot's read-only runs, so it is the option to pick if those start failing (see Accepted trade-offs).

## Risks

- If `contributor-pr-dispatch.yml` does not start a write-token run (an untrusted contributor), a fork PR gets no sticky comment or labels from review events. That is the intended behaviour for untrusted forks and matches the existing `pull_request` handling.
- A future write step added to `ship-gate.yml` must use the same fork condition. The comment on the sticky-comment step documents the rule; `tests/ship-policy.test.js` covers the policy script, not the YAML conditions.
- The "Checkout trusted main" steps are only trustworthy on `workflow_dispatch` runs: on `pull_request` and `pull_request_review` runs GitHub takes the workflow file from the PR's merge ref, so a fork could rewrite these guards for its own run. That run still has no write token and no secrets, and the dispatch run re-evaluates from main before merging. The guards prevent 403 noise; they are not a defence against a malicious fork.

## Accepted trade-offs

- **Trusted fork PRs are not unblocked by a review.** After this change a review on a trusted contributor's fork PR starts only a read-only run. The PR is picked up by the next write-token run: a push, a label change, or the steward re-dispatch (`.github/workflows/pr-stale-sweeper.yml`, hourly), so up to about an hour of delay. Before #5510 the same review run failed with 403 and wrote nothing either, so this is not a regression. The `workflow_run` alternative above removes the delay if it matters later.
- **Dependabot PRs.** Dependabot-triggered runs on its own same-repository PRs also get a read-only token, and the fork condition is false for them. Out of scope here because the failure seen was the fork case; if Dependabot runs start failing with 403, add `github.actor == 'dependabot[bot]'` to the read-only test or switch to the runtime check.
- **The condition is copied four times and is untested.** Folding it into one `readonly` output on the `policy` job and adding a YAML guard test is worthwhile, but it is a separate change to `ship-gate.yml` (which needs its own design review). Accepted for now; the hourly zero-backlog routine tracks it.

## Files

- `.github/workflows/ship-gate.yml`: the four conditions above (6 lines added, 5 removed in #5510).

## Detailed Implementation Plan

1. In `.github/workflows/ship-gate.yml`, replace `github.event_name == 'pull_request'` with `(github.event_name == 'pull_request' || github.event_name == 'pull_request_review')` inside the fork test of: the `concurrency.group` expression, the `if:` of "Post sticky review comment and labels", the `if:` of the `flag` job and the `if:` of the `merge` job. Keep every other operand of those expressions unchanged.
2. Extend the sticky-comment step's comment to say that `pull_request_review` runs from forks also have a read-only token, citing the CodeRabbit 403 on #5435.
3. Verify. Expected: a review on a fork PR produces a `policy` job that succeeds with the write step skipped, and the write-token dispatch run still comments and labels. Observed after merge: the check runs on #5435's head commit show `policy` and `test` success with `flag` and `merge` skipped, and the PR carried the `routine` and `needs-fix` labels that only a write-token run can set. (#5435 was later landed as #5522 and closed.)
4. Rollback: `git revert 91e3d45` restores the earlier behaviour (fork review runs fail with 403 again). The revert edits `ship-gate.yml`, which the design-review gate treats as zero-threshold, so the revert PR must link this doc too.

<!-- design-review
verdict: GO
doc_sha256: b8ca3b08c2bcf138760738c56490d7237750aa1fa8fd495d53f92ba0a5e45835
author_run: session_01XTbxEWJGNspSBuRW6aYGmd
stamped_at: 2026-12-01T20:11:57Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-01-ship-gate-fork-review-readonly/comprehension.md
report_sha256 comprehension: 70bc95cc23535e2ef1c3e329d1375327e5c564ecfac23a6597a2d60812edcc92
review adversarial: docs/designs/reviews/2026-12-01-ship-gate-fork-review-readonly/adversarial.md
report_sha256 adversarial: 7d14cadc0a8c8379f04bf9fa946beaff8cc214b210456ecb22414dc5b3aaf95b
review readiness: docs/designs/reviews/2026-12-01-ship-gate-fork-review-readonly/readiness.md
report_sha256 readiness: 38570f2f34eefa8ef4598c0efac4cfa1a5c7e84dfd2b76a5594a9c73da6a831e
-->
