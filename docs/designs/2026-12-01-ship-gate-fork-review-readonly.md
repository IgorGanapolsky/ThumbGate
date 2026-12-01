# Ship gate: skip write steps on read-only fork review runs

Status: retroactive design for commit 91e3d45 (#5510), which reached `main` on 2026-12-01 before a design review (issue #5516).

## Problem

`.github/workflows/ship-gate.yml` runs on `pull_request`, `pull_request_review` and `workflow_dispatch`. When the pull request comes from a fork, GitHub gives the `pull_request` and `pull_request_review` runs a read-only `GITHUB_TOKEN`, whatever the workflow's `permissions:` block asks for.

Before #5510 the workflow already skipped its write steps (sticky review comment and labels, the `flag` job that adds `needs-fix`, and the `merge` job) for a fork's `pull_request` run. It did not skip them for a fork's `pull_request_review` run. On 2026-12-01 CodeRabbit submitted a review on contributor PR #5435 (from `jnrahme/ThumbGate`). That started a `pull_request_review` run whose "Post sticky review comment and labels" step called the GitHub API with the read-only token, got HTTP 403, and failed the `policy` job. The PR showed a red check although nothing in the contributor's change was wrong.

For trusted contributors, `.github/workflows/contributor-pr-dispatch.yml` already starts a separate `workflow_dispatch` run of the ship gate with a write token. That run is the one meant to comment, label and merge. So the read-only run should only evaluate and test, never write.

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

1. **Concurrency group.** The `-fork-readonly` suffix now also applies to fork review runs, so a read-only review run cannot cancel (or be cancelled by) the write-token `workflow_dispatch` run for the same PR.
2. **"Post sticky review comment and labels" step** in the `policy` job: skipped on fork review runs. The step's comment says why.
3. **`flag` job** (adds `needs-fix` on red tests): skipped on fork review runs.
4. **`merge` job**: skipped on fork review runs.

The `policy` evaluation step and the `test` job still run on fork review runs, so the check still reports whether the change passes. Same-repository PRs and `workflow_dispatch` runs are unaffected: the condition is false for them, so they comment, label, flag and merge as before.

## Alternatives

- **Drop `pull_request_review` from the triggers.** Rejected: a review on a same-repository PR (approval, or resolving threads) is what re-runs the gate so it can merge with zero open threads. Removing the trigger would stall internal PRs.
- **`pull_request_target` for reviews.** Rejected: it runs with a write token in the base repository's context, and checking out or testing fork code under it is the classic "pwn request" pattern. The existing dispatch route already gives trusted contributors a write-token run without that risk.
- **`continue-on-error: true` on the write step.** Rejected: it would hide real 403s and other failures on same-repository runs and still leave `flag`/`merge` trying to write.
- **Check token permissions at runtime.** Rejected: more code and an extra API call for something the event payload already tells us.

## Risks

- If `contributor-pr-dispatch.yml` does not start a write-token run (an untrusted contributor), a fork PR gets no sticky comment or labels from review events. That is the intended behaviour for untrusted forks and matches the existing `pull_request` handling.
- A future write step added to `ship-gate.yml` must use the same fork condition. The comment on the sticky-comment step documents the rule; `tests/ship-policy.test.js` covers the policy script, not the YAML conditions.

## Files

- `.github/workflows/ship-gate.yml`: the four conditions above (6 lines added, 5 removed in #5510).

## Detailed Implementation Plan

1. In `.github/workflows/ship-gate.yml`, replace `github.event_name == 'pull_request'` with `(github.event_name == 'pull_request' || github.event_name == 'pull_request_review')` inside the fork test of: the `concurrency.group` expression, the `if:` of "Post sticky review comment and labels", the `if:` of the `flag` job and the `if:` of the `merge` job. Keep every other operand of those expressions unchanged.
2. Extend the sticky-comment step's comment to say that `pull_request_review` runs from forks also have a read-only token, citing the CodeRabbit 403 on #5435.
3. Verify: a CodeRabbit review on a fork PR produces a `policy` job that succeeds with the write step skipped, and the write-token dispatch run still comments and labels. Observed after merge: #5435's later checks show `policy` success with `flag` and `merge` skipped on the read-only run.
4. Rollback: `git revert 91e3d45` restores the earlier behaviour (fork review runs fail with 403 again).
