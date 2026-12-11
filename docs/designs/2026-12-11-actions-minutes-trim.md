# Actions minutes trim: stop low-value ship-gate re-runs, skip Sentry on docs-only pushes, cap two jobs

## Problem

December 2026 gross GitHub Actions usage for this public repo was about 21,000 Linux minutes (billing page, `IgorGanapolsky/ThumbGate`: $127.89 gross, $0 billed because public repos run on free standard runners). The same account has private repos whose overage exhausted a $5 budget on 2026-12-11, so wasted runs here are an avoidable habit and a reputation cost, not a bill. Measured from 5,929 workflow runs between 2026-12-02 and 2026-12-11:

- `ship-gate` ran 621 times on `pull_request`, 211 times on `pull_request_review` and 85 times by dispatch, about 3,300 billed minutes (job minutes are rounded up per job).
- The 211 `pull_request_review` runs are mostly plain `commented` reviews from review bots. A `commented` review cannot approve, request changes or dismiss anything, so it cannot change what the gate decides; yet each one reruns policy, test and merge jobs on the same head commit.
- `sentry-release.yml` ran 222 times (one per push to `main`, one billed minute each) including docs-only and tests-only pushes that ship no runtime code, and its release step is `continue-on-error`.
- `pr-size.yml` and `sentry-release.yml` set no `timeout-minutes`, so a hung job would run to the six-hour default.

## Goals and non-goals

Goals: remove clearly redundant runs and add two timeouts, with no check made weaker. Non-goals: consolidating the roughly one-minute per-PR checks into one job (see Alternatives), changing which checks run on a PR, changing merge rules, touching deploy, publish or billing workflows, changing `config/ship-policy.json` or any gate script.

## Plan

1. `.github/workflows/ship-gate.yml`: the `policy` job `if:` gains `(github.event_name != 'pull_request_review' || github.event.review.state != 'commented') &&` in front of the existing condition, which is otherwise unchanged. `test`, `flag` and `merge` depend on `policy`, so they skip with it. Review states `approved`, `changes_requested` and `dismissed` still run the whole gate. The hourly `Stale PR Steward` dispatch still re-evaluates every PR, so a PR whose last event was a comment is still picked up within the hour.
2. `.github/workflows/sentry-release.yml`: add a `paths:` filter to the `push` trigger (`src/**`, `scripts/**`, `bin/**`, `public/**`, `config/**`, `adapters/**`, `plugins/**`, `package.json`, `package-lock.json`, this workflow) so pushes that touch only docs, tests, workflows or `.changeset/` do not create a Sentry release; and add `timeout-minutes: 5` to the job.
3. `.github/workflows/pr-size.yml`: add `timeout-minutes: 5` to the `pr-size` job. Its steps are unchanged, so the required check name `pr-size` (listed in `config/merge-quality-checks.json`) is unchanged.
4. `CLAUDE.md`: add the "Actions Minutes: Push Less" rule (one PR per task, batch commits). Documentation only.

Expected effect: about 200 fewer `ship-gate` runs and 200 fewer `sentry-release` runs per 10 days, roughly 1,000 to 1,200 billed minutes, about 5 percent of December gross. This is measured from run counts times sampled job minutes; it is an estimate, not a guarantee.

## Alternatives

- **Merge `pr-size`, `npm-published-versions` and `design-review` into one job.** Saves about one billed minute per PR event (about 3 to 4 percent). Rejected for now: `pr-size` is a named check in `config/merge-quality-checks.json` and was wired into the ruleset, and `design-review` is a protected gate that PRs are judged on by the base copy, so renaming or merging checks risks a silent hole in what a PR must pass. The saving does not justify the contract risk.
- **Skip `ship-gate` on draft PRs.** Saves more, rejected: agent threads open drafts and read CI results on them, and the Stale PR Steward and zero-backlog sweep decide readiness from check results.
- **Raise or remove the hourly steward dispatch.** Rejected: it is the safety net that makes skipping comment-only reviews safe.
- **Skip the Sentry release entirely.** Rejected: production release tracking is wanted for code pushes.

## Risks

- A review that is only `commented` but unblocks a PR (for example a human replying "done" on a thread) no longer re-runs the gate immediately. Mitigation: the gate re-reads review threads on every run, and the hourly steward re-dispatches it; approvals and change requests, the events that change a decision, still trigger it. Worst case is up to one hour of added merge latency for a PR whose only new event is a comment.
- A Sentry release is not created for a docs-only push. The next code push creates one at its own commit sha; Sentry associates by commit, so no code release is missed.
- Path filters on `push` do not apply to `workflow_dispatch`; manual runs are unchanged (the workflow has none).

## Files

- `.github/workflows/ship-gate.yml`
- `.github/workflows/sentry-release.yml`
- `.github/workflows/pr-size.yml`
- `CLAUDE.md`
- `docs/designs/2026-12-11-actions-minutes-trim.md`

## Detailed Implementation Plan

1. In `ship-gate.yml`, locate the `policy` job's `if: >-` block (lines after the comment about control labels) and wrap the existing three-way condition in parentheses, prefixed by the `pull_request_review` guard joined with `&&`. Do not edit any other job. `github.event.review.state` is lowercase (`commented`, `approved`, `changes_requested`, `dismissed`) in the webhook payload.
2. In `sentry-release.yml`, add the `paths:` list under `on.push` after `branches: [main]`, and `timeout-minutes: 5` under the `sentry` job after `if:`.
3. In `pr-size.yml`, add `timeout-minutes: 5` after `runs-on: ubuntu-latest` of the `pr-size` job. The slowest observed run is under two minutes.
4. Add the CLAUDE.md section above "Files You Must Not Commit".
5. Verify: `node --test tests/ship-policy.test.js tests/deployment.test.js` and tests mentioning `CLAUDE.md`, `node scripts/docs-drift-check.js`, then compare run counts per workflow for 10 days after merge against the 10 days measured.
6. Rollback: revert the PR; nothing else depends on the change.
