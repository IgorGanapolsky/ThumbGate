# Ship gate draft and hold pre-merge guard

*   **Author:** Antigravity CTO Session
*   **Status:** Proposed (Revision 2 — addresses Comprehension and Adversarial review findings)
*   **Date:** 2026-12-26
*   **Brief:** [concepts_brief.md](reviews/2026-12-26-ship-gate-draft-guard/concepts_brief.md)

## Terms

*   **Ship gate (`.github/workflows/ship-gate.yml`):** Automated pull request gate with four jobs:
    *   `policy`: checks out `main` (never the PR head), runs `node scripts/ship-policy.js evaluate --pr "$PR_NUMBER"` against `config/ship-policy.json`, emits `verdict` (`auto`, `human`, or `hold`), `tests`, and `head_sha`, posts a sticky review comment, and updates labels via `case "$VERDICT"`: `auto` adds `routine` and removes `needs-igor`; `human` adds `needs-igor` and removes `routine`; `*` (`hold`) removes `routine`.
    *   `test`: runs when `verdict != 'hold'`; checks out `head_sha` and executes the selected test files.
    *   `flag`: runs when `test` fails on a same-repo PR; adds the `needs-fix` label so automated stewards and authors see the failure immediately.
    *   `merge`: runs when `verdict == 'auto'` and `test` succeeded on a same-repo PR (or on a `workflow_dispatch` run); checks out `main`, enters the **check-wait loop** (polling `node scripts/ship-policy.js checks --pr "$PR_NUMBER"` every 30 seconds up to `config/ship-policy.json`'s `checkWaitMinutes`, default 12 minutes, until external required/non-optional status checks are `green`), verifies merge preconditions, and executes `gh pr merge "$PR_NUMBER" --squash --delete-branch --match-head-commit "$HEAD_SHA"`.
*   **Control labels (`do-not-merge`, `automerge`, `igor-review`):** Maintainer labels defined in `config/ship-policy.json` (`labels.hold`, `labels.optIn`, `labels.ownerReview`). In `ship-gate.yml`'s `concurrency.group`, non-control label churn (`routine`, `needs-igor`, `needs-fix`) appends `-label-<run_id>` so the workflow's own label edits never cancel an active `test` or `merge` run, whereas control labels stay in the main `ship-gate-<PR_NUMBER>` group (`cancel-in-progress: true`) so adding `do-not-merge` or `igor-review` cancels an in-flight merge.
*   **Fork concurrency isolation & fork write guard:** Cross-repository `pull_request` / `pull_request_review` events run with a read-only `GITHUB_TOKEN`. In `ship-gate.yml`, non-control-label fork events append `-fork-readonly` to the concurrency group so a fork webhook cannot cancel a write-token run dispatched by the steward; additionally, `Post sticky review comment and labels`, `flag`, and `merge` are skipped on cross-repo `pull_request` / `pull_request_review` events (the **fork write guard**).
*   **Stale PR Steward (`.github/workflows/pr-stale-sweeper.yml`):** Hourly scheduled workflow that dispatches `ship-gate.yml` via `workflow_dispatch` (`-f pr_number="$n"`) with a write token for eligible open, non-draft fork PRs (`isCrossRepository and (.isDraft | not)`) and routine PRs waiting on check/thread updates.
*   **`igor-review` + `ownerApprovedHead`:** Unlike `do-not-merge` (which is an unconditional `hold`), `igor-review` routes a PR to `human` unless `policy.owner` (`IgorGanapolsky`) has an active `APPROVED` review on the exact `head_sha` (`ownerApprovedHead`), in which case `evaluatePr` promotes the verdict to `auto`. Neither `ship-policy.js` nor `ship-gate.yml` ever removes `igor-review`.
*   **Repo verification gates:** `.changeset/*.md` provides release-note entries verified by `tests/changeset-check.test.js`; `scripts/design-review-gate.js` enforces Elephant-Goldfish design docs on protected paths (including `zeroThreshold` files `.github/workflows/ship-gate.yml` and `scripts/ship-policy.js`); `scripts/docs-drift-check.js` verifies docs stay aligned with package metadata.

## Overview

When a pull request is converted to draft, closed, labelled with a hold (`do-not-merge` or unapproved `igor-review`), or pushed with a new commit after `ship-gate`'s `policy` job has already emitted `verdict=auto`, the in-flight `merge` job currently either wastes up to 12 minutes in the check-wait loop, wrongly adds `needs-fix`, or crashes when `gh pr merge` fails with `GraphQL: Pull Request is still a draft`. This design closes the gap in two layers: subscribing `.github/workflows/ship-gate.yml` to `converted_to_draft`, and adding a single-source-of-truth `pre-merge-check` command in `scripts/ship-policy.js` (with full fail-closed validation and review-thread pagination) invoked by the `merge` job before the check-wait loop, before adding `needs-fix`, and immediately before `gh pr merge`.

## Problem

On PR #6957 (`claude/post-graphics-1224`), every test and security check passed, yet `ship-gate:merge` failed permanently on commit `5e30ae23d8cd16e9f1a101527949b1f81780e25e` (run `51821945640`, job `160211460155`):

1. At `2026-12-25T17:28:17Z`, removing `do-not-merge` started `ship-gate`. `policy` evaluated the non-draft PR as `verdict=auto` and applied `routine`.
2. At `2026-12-25T17:29:21Z`, while `test` was running, the PR was converted to draft (GitHub timeline event `convert_to_draft`, Actions webhook action `converted_to_draft`).
3. `.github/workflows/ship-gate.yml` subscribes to `pull_request.types: [opened, synchronize, reopened, ready_for_review, labeled, unlabeled]` — `converted_to_draft` is missing. The in-flight run was neither cancelled nor re-evaluated to `verdict=hold` (leaving the stale `routine` label on the PR).
4. At `2026-12-25T17:30:33Z`, the `merge` job queried only `reviewThreads` (0 open threads), removed `needs-fix`, and ran `gh pr merge 6957 --squash --delete-branch --match-head-commit 5e30ae23...`, which exited `1` with `GraphQL: Pull Request is still a draft (mergePullRequest)`.

The same pre-merge race also affects PRs that are closed/merged externally, labelled `do-not-merge` or unapproved `igor-review`, or updated with a new head commit while `test` or the `merge` check-wait loop is running, and can cause `merge` to misapply `needs-fix` on a drafted or held PR when `state != green`.

## Goals

*   Converting a same-repo PR to draft cancels any in-flight `ship-gate` run via `ship-gate-<PR_NUMBER>` and re-runs `policy` so it emits `verdict=hold` and removes `routine`. Converting a fork PR to draft cancels any in-flight steward-dispatched run for that same PR (while keeping the fork write guard intact).
*   `scripts/ship-policy.js` owns the live pre-merge GraphQL query and decision logic (`evaluatePreMerge` + `pre-merge-check`), eliminating duplicate GraphQL queries in YAML.
*   Preserve owner-approved `igor-review` auto-merge: `do-not-merge` always skips; `igor-review` skips **only** when `policy.owner` does not hold an active `APPROVED` review on the tested `head_sha`.
*   Avoid wasting up to 12 minutes in the check-wait loop and never apply `needs-fix` when a PR is already draft, closed/merged, held, or superseded by a newer commit.
*   Paginate `reviewThreads` so a PR with >100 resolved threads is evaluated accurately rather than falsely trapped in `needs-fix`.
*   Fail closed (`action: 'error'`, job exits `1`, never merges) on GraphQL `errors`, transport/auth failures, missing/malformed fields (`state`, `isDraft`, `headRefOid`, `labels`, `reviewThreads`), or unverified pagination truncation.

## Non-Goals

*   Adding any new GitHub Actions workflow.
*   Changing `config/ship-policy.json` schema, labels, or branch-protection rules.
*   Auto-marking draft PRs ready or auto-merging draft PRs.
*   Subscribing `ship-gate.yml` to `pull_request.types: closed` (would trigger a `policy` runner on every merged/closed PR; `pre-merge-check` already handles closed/merged PRs cleanly before and after the check-wait loop).

## Critical User Journeys (CUJs)

### CUJ 1: Same-repo PR converted to draft while `ship-gate` is in flight

*   **Given**: A routine same-repo PR has `ship-gate` running in `test` or waiting in `merge`.
*   **When**: An author or coordinator converts the PR to draft.
*   **Then**: GitHub fires `pull_request` (`converted_to_draft`), cancelling the in-flight run under `ship-gate-<PR_NUMBER>`. The new `policy` job computes `verdict=hold`, removes `routine`, and skips `test`, `flag`, and `merge`. Even if `merge` runs before cancellation completes, `pre-merge-check` sees `isDraft: true`, returns `action: 'skip'`, logs a `::warning::`, does not add `needs-fix`, and exits `0`.

### CUJ 2: Owner-approved `igor-review` PR auto-merges without getting stuck

*   **Given**: A PR is labelled `igor-review` (which `ship-gate` never removes) and `IgorGanapolsky` submits an `APPROVED` review on the exact `head_sha`, so `policy` emits `verdict=auto` and `test` passes.
*   **When**: `merge` runs `pre-merge-check --pr "$PR_NUMBER" --repo "$GH_REPO" --head-sha "$HEAD_SHA"`.
*   **Then**: `evaluatePreMerge` verifies `policy.owner` holds an active `APPROVED` review on `HEAD_SHA`, returns `{ ok: true, action: 'merge' }`, removes `needs-fix`, and runs `gh pr merge --squash --delete-branch --match-head-commit "$HEAD_SHA"`. If `igor-review` is added **without** owner approval on `HEAD_SHA` (or approval was on an older commit), `evaluatePreMerge` returns `action: 'skip'` and does not merge.

### CUJ 3: Unresolved review threads, >100 resolved threads, or malformed GraphQL state

*   **Given**: A routine PR reaches `merge` with green checks.
*   **When**:
    *   At least one review thread is unresolved -> `pre-merge-check` returns `action: 'needs-fix'`; `merge` logs `::warning::`, adds `needs-fix`, and exits `0`.
    *   The PR has 120 historical review threads, all resolved -> `fetchPreMergeState` paginates `reviewThreads` using `after: $cursor`, finds `0` unresolved threads, and returns `action: 'merge'`.
    *   The GraphQL response contains `errors`, fails transport, or omits `headRefOid` / `isDraft` / `state` -> `pre-merge-check` returns `action: 'error'`; `merge` logs `::error::` and exits `1` without merging.

### CUJ 4: PR converted to draft or held while checks are still pending/red

*   **Given**: `merge` is waiting in the check-wait loop (or started via `workflow_dispatch` on a draft/held PR) and checks are pending or red.
*   **When**: The pre-loop `pre-merge-check` runs (or the post-loop `state != green` check runs after a mid-loop draft/hold change).
*   **Then**: `pre-merge-check` returns `action: 'skip'`, logging a `::warning::` and exiting `0` immediately without waiting 12 minutes and without adding `needs-fix`.

## Technical Plan (Architecture)

```text
pull_request (converted_to_draft)
   └─► concurrency: ship-gate-<PR> (cancel-in-progress: true)
          └─► policy (on main) ─► evaluatePr (isDraft=true) ─► verdict=hold
                 ├─► same-repo: posts hold comment, removes routine
                 └─► fork: cancels in-flight steward run; fork write guard skips mutations

merge job (on main, verdict == 'auto' && test == 'success')
   ├─► [1] pre-merge-check (before check-wait loop)
   │        ├─► skip  ─► ::warning::, exit 0 (no wait, no needs-fix)
   │        ├─► error ─► ::error::, exit 1 (fail closed)
   │        └─► merge / needs-fix ─► continue to check-wait loop
   ├─► [2] check-wait loop (up to checkWaitMinutes)
   │        └─► if state != green:
   │               re-run pre-merge-check ─► if skip: ::warning::, exit 0 (no needs-fix)
   │                                       ─► if error: ::error::, exit 1
   │                                       ─► else: ::warning::, add needs-fix, exit 0
   └─► [3] pre-merge-check (after checks == green, immediately before gh pr merge)
            ├─► merge     ─► remove needs-fix, gh pr merge --match-head-commit "$HEAD_SHA"
            ├─► skip      ─► ::warning::, exit 0 (no needs-fix, no merge)
            ├─► needs-fix ─► ::warning::, add needs-fix, exit 0
            └─► error / * ─► ::error::, exit 1 (fail closed)
```

### 1. Workflow trigger and concurrency (`.github/workflows/ship-gate.yml`)

*   Add `converted_to_draft` to `on.pull_request.types`:
    `types: [opened, synchronize, reopened, ready_for_review, converted_to_draft, labeled, unlabeled]`
*   In `concurrency.group`, the existing fork isolation suffix (lines 46–48) is:
    ```yaml
    ${{
    ((github.event_name == 'pull_request' || github.event_name == 'pull_request_review') && github.event.pull_request.head.repo.full_name != github.repository &&
     !contains(fromJSON('["do-not-merge","automerge","igor-review"]'), github.event.label.name))
    && '-fork-readonly' || '' }}
    ```
    Add `&& github.event.action != 'converted_to_draft'` inside that predicate so a fork PR's `converted_to_draft` event lands in `ship-gate-<PR_NUMBER>` and cancels an in-flight steward-dispatched run for that PR. The fork write guard on `Post sticky review comment and labels`, `flag`, and `merge` stays unchanged.

### 2. Pure evaluator and GraphQL fetcher (`scripts/ship-policy.js`)

*   `unwrapPullRequest(raw)`:
    *   Rejects non-objects or any payload with `Array.isArray(raw.errors) && raw.errors.length > 0` by returning `{ error: 'GraphQL response contained errors.' }`.
    *   Accepts either `{ data: { repository: { pullRequest } } }` or a direct pull request object, returning `{ pr }` or `{ error: 'Malformed pull request state payload.' }`.
*   `evaluatePreMerge(raw, options = {})`:
    *   `options`: `{ expectedHeadSha = '', policy = loadPolicy() }`.
    *   If `options.expectedHeadSha !== undefined && typeof options.expectedHeadSha !== 'string'`, fail closed with `action: 'error'`, reason `'Invalid expectedHeadSha option.'`.
    *   Unwrap `raw`; on error or if `typeof pr.state !== 'string' || typeof pr.isDraft !== 'boolean' || typeof pr.headRefOid !== 'string' || !pr.headRefOid`, return `{ ok: false, action: 'error', reason: 'Malformed pull request state payload.', openThreads: null }`.
    *   If `pr.state !== 'OPEN'`, return `{ ok: false, action: 'skip', reason: \`PR state is ${pr.state}, not OPEN.\`, openThreads: 0 }`.
    *   If `pr.isDraft === true`, return `{ ok: false, action: 'skip', reason: 'PR is a draft.', openThreads: 0 }`.
    *   Validate `pr.labels`: accept array or `{ nodes, pageInfo }`. If missing, if `pageInfo && pageInfo.hasNextPage === true`, or if any entry is neither a non-empty string nor an object with non-empty string `name`, return `{ ok: false, action: 'error', reason: 'Could not read full label list.', openThreads: null }`.
    *   Normalize label names with `.toLowerCase()` into a `Set`.
    *   Read `holdLabel = ((policy.labels && policy.labels.hold) || 'do-not-merge').toLowerCase()` and `ownerLabel = ((policy.labels && policy.labels.ownerReview) || 'igor-review').toLowerCase()`.
    *   If `labelSet.has(holdLabel)`, return `{ ok: false, action: 'skip', reason: \`Labelled ${holdLabel}.\`, openThreads: 0 }`.
    *   If `options.expectedHeadSha && pr.headRefOid !== options.expectedHeadSha`, return `{ ok: false, action: 'skip', reason: \`Head commit moved from ${options.expectedHeadSha.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)}.\`, openThreads: 0 }`.
    *   If `labelSet.has(ownerLabel)`:
        *   Validate `pr.reviews` (array or `{ nodes, pageInfo }`). If missing or any node is not an object, return `{ ok: false, action: 'error', reason: 'Could not verify owner approval for owner-review label.', openThreads: null }`.
        *   Check whether `nodes` contains an active `APPROVED` review (`!r.state || r.state === 'APPROVED'`) whose `author && typeof r.author.login === 'string' && r.author.login.toLowerCase() === owner` (where `owner = (policy.owner || 'IgorGanapolsky').toLowerCase()`) and whose `commit && r.commit.oid === targetSha` (where `targetSha = options.expectedHeadSha || pr.headRefOid`).
        *   If NOT approved and `pageInfo && (pageInfo.hasPreviousPage === true || pageInfo.hasNextPage === true)`, fail closed: `{ ok: false, action: 'error', reason: 'Approval list truncated; cannot verify owner approval.', openThreads: null }`.
        *   If NOT approved, return `{ ok: false, action: 'skip', reason: \`Labelled ${ownerLabel} without owner approval on ${targetSha.slice(0, 7)}.\`, openThreads: 0 }`.
    *   Validate `pr.reviewThreads`: accept array or `{ nodes, pageInfo }`. If missing or if any node is not an object with `typeof t.isResolved === 'boolean'`, return `{ ok: false, action: 'error', reason: 'Could not read review threads.', openThreads: null }`.
    *   Count `openThreads = nodes.filter((t) => t.isResolved === false).length`.
    *   If `openThreads > 0`, return `{ ok: false, action: 'needs-fix', reason: \`${openThreads} review thread(s) open.\`, openThreads }`.
    *   If `pageInfo && pageInfo.hasNextPage === true`, return `{ ok: false, action: 'error', reason: 'Review thread list truncated; cannot confirm all threads are resolved.', openThreads: null }`.
    *   Return `{ ok: true, action: 'merge', reason: 'Ready to merge.', openThreads: 0 }`.
*   `fetchPreMergeState(prNumber, repo, options = {})`:
    *   Splits `repo` (`owner/name`) and queries GitHub GraphQL via `gh api graphql`:
        ```graphql
        query($owner:String!,$name:String!,$n:Int!,$threadCursor:String){
          repository(owner:$owner,name:$name){
            pullRequest(number:$n){
              state isDraft headRefOid
              labels(first:100){nodes{name} pageInfo{hasNextPage}}
              reviews(states:[APPROVED],last:100){nodes{state author{login} commit{oid}} pageInfo{hasPreviousPage}}
              reviewThreads(first:100,after:$threadCursor){nodes{isResolved} pageInfo{hasNextPage endCursor}}
            }
          }
        }
        ```
    *   Paginates `reviewThreads` while `hasNextPage && endCursor` up to `MAX_THREAD_PAGES = 20` (2,000 threads), merging all `nodes` and keeping the final `pageInfo.hasNextPage` (so if >2,000 threads exist with 0 unresolved, `evaluatePreMerge` fails closed with `action: 'error'`).
    *   Short-circuits pagination immediately if an unresolved thread is already found or if `state !== 'OPEN'` or `isDraft === true`.
*   CLI subcommand `pre-merge-check`:
    *   Usage: `node scripts/ship-policy.js pre-merge-check (--pr <N> [--repo <o/r>] | --stdin) [--head-sha <sha>] [--policy <file>]`
    *   Validation: requires exactly one of `--pr` (non-empty string) or `--stdin`; if `--head-sha` is present, its value must be a non-empty string (not boolean `true` from `parseArgs`). Invalid arguments print usage to stderr and exit `2`.
    *   Execution: wraps JSON parsing / `fetchPreMergeState` in `try/catch`; on any transport/JSON error, emits `{"ok":false,"action":"error","reason":"...","openThreads":null}` to stdout and exits `0` so the workflow's `set -euo pipefail` shell always parses `action` and emits a structured `::error::` before exiting `1`.
    *   Update `usage:` line in `main()` to `usage: ship-policy.js evaluate|select-tests|checks|pre-merge-check`.

### 3. Safe shell invocation in `.github/workflows/ship-gate.yml`

*   In `merge`, define a shell helper `check_pre_merge()` (no `eval`, no raw pipe into `set -euo pipefail`, no IFS splitting):
    ```bash
    check_pre_merge() {
      pm_json="$(node scripts/ship-policy.js pre-merge-check --pr "$PR_NUMBER" --repo "$GH_REPO" --head-sha "$HEAD_SHA")"
      pm_action="$(PM_JSON="$pm_json" node -e 'console.log(JSON.parse(process.env.PM_JSON).action || "")')"
      pm_reason="$(PM_JSON="$pm_json" node -e 'console.log(JSON.parse(process.env.PM_JSON).reason || "")')"
    }
    ```
*   Call `check_pre_merge` before the check-wait loop:
    *   `skip` -> `echo "::warning::$pm_reason Skipping merge."`, `exit 0`.
    *   `error` or empty -> `echo "::error::Pre-merge check failed: $pm_reason"`, `exit 1`.
*   Run the existing check-wait loop. If `state != green`:
    *   Call `check_pre_merge`: if `skip`, `echo "::warning::$pm_reason Skipping merge."` and `exit 0` (no `needs-fix`); if `error`, `echo "::error::Pre-merge check failed: $pm_reason"` and `exit 1`; otherwise keep the existing `::warning::Checks are $state...` + `gh pr edit "$PR_NUMBER" --add-label needs-fix || true` + `exit 0`.
*   After `state == green`, call `check_pre_merge` immediately before `gh pr merge`:
    *   `merge` -> remove `needs-fix`, run `GH_TOKEN="$MERGE_TOKEN" gh pr merge "$PR_NUMBER" --squash --delete-branch --match-head-commit "$HEAD_SHA"`.
    *   `needs-fix` -> `echo "::warning::$pm_reason Not merging until they are answered."`, `gh pr edit "$PR_NUMBER" --add-label needs-fix || true`, `exit 0`.
    *   `skip` -> `echo "::warning::$pm_reason Skipping merge."`, `exit 0`.
    *   `*` (`error` or unknown) -> `echo "::error::Pre-merge check failed: $pm_reason"`, `exit 1`.

## Alternatives Considered

### Alternative A: Keep the GraphQL query in `.github/workflows/ship-gate.yml` and pipe into `ship-policy.js --stdin`

*   **Pros**: Keeps GraphQL visible directly in the YAML file.
*   **Cons**: Duplicates GraphQL ownership outside `scripts/ship-policy.js` (unlike `evaluate` and `checks`), prevents cursor pagination for >100 review threads in clean Node code, and causes `set -euo pipefail` to abort the pipeline before structured `action: 'error'` handling runs if `gh api graphql` fails.
*   **Reason for Rejection**: Rejected by author — owning the GraphQL fetch and pagination inside `scripts/ship-policy.js` matches `evaluate` and `checks`, supports clean pagination, and preserves fail-closed structured output while keeping `--stdin` for offline tests.

### Alternative B: Add only `converted_to_draft` without a pre-merge guard

*   **Pros**: Single-line YAML edit.
*   **Cons**: Leaves the timing window between `policy` and `gh pr merge` open, does not guard `workflow_dispatch` runs on draft/held PRs, and lets `merge` misapply `needs-fix` on drafted PRs while checks are pending.
*   **Reason for Rejection**: Rejected by author — defense in depth closes both the trigger gap and the pre-merge race.

### Alternative C: Swallow `gh pr merge` errors with `|| true`

*   **Pros**: Never produces a red `merge` job.
*   **Cons**: Silently hides genuine failures (expired PAT, branch-protection rejection, merge conflicts, GitHub outages).
*   **Reason for Rejection**: Rejected by author — violates fail-closed reliability.

### Alternative D: Also add `closed` to `on.pull_request.types`

*   **Pros**: Cancels in-flight `test`/`merge` jobs immediately upon PR close/merge.
*   **Cons**: Fires a `policy` runner on every merged or closed PR in the repository (wasting Actions runs on every normal merge) and requires guarding `policy` against commenting on closed PRs.
*   **Reason for Rejection**: Rejected by author — `pre-merge-check` already catches closed/merged PRs before and after the check-wait loop without triggering extra runs on every merge.

## Risks & Mitigations

*   **Residual TOCTOU window (1–2 seconds between `pre-merge-check` and `gh pr merge`):** No client-side check can eliminate a concurrent mutation arriving after the GraphQL read and before `mergePullRequest`. Mitigations:
    *   Head-SHA races are closed server-side by `--match-head-commit "$HEAD_SHA"`.
    *   Draft/closed races are rejected server-side by GitHub's `mergePullRequest` mutation (never merges an unintended draft/closed PR; in that rare 1–2 s window `gh pr merge` still fails safely).
    *   `do-not-merge` / `igor-review` labels are not enforced server-side by GitHub; `concurrency.group` cancels in-flight runs immediately when those labels are applied, shrinking the window to webhook delivery latency.
*   **Fork `converted_to_draft` behavior and trust boundary:** Allowing a fork PR's `converted_to_draft` action into `ship-gate-<PR_NUMBER>` lets the fork author cancel an in-flight steward run only for their own PR number; the fork write guard still prevents any write step (`Post sticky review comment and labels`, `flag`, `merge`) from executing with untrusted input. Because the fork write guard skips removing `routine`, a drafted fork PR may keep the `routine` label until ready/re-evaluated, but the Stale PR Steward filters `isCrossRepository and (.isDraft | not)` and will not re-dispatch a drafted fork PR, and any running `merge` job's `pre-merge-check` skips drafts.
*   **Pagination ceilings:** `fetchPreMergeState` paginates `reviewThreads` up to 20 pages (2,000 threads); `labels` and `reviews(states:[APPROVED])` fetch up to 100 entries. If any limit is exceeded when needed for a decision, `evaluatePreMerge` fails closed (`action: 'error'`) rather than merging blindly.
*   **Transient GitHub API / GraphQL errors:** Caught in `pre-merge-check`, returning `action: 'error'`, causing `merge` to emit `::error::` and exit `1` without merging (fail closed).

## Accepted trade-offs

*   `converted_to_draft` does not erase an older failed check run from a previous push, but it triggers a fresh `policy` run on the same head SHA that transitions to `hold`, removes `routine` (on same-repo PRs), and skips `merge`.
*   A fork PR converted to draft retains its `routine` label until re-opened/re-evaluated because fork events have a read-only token; safety is preserved by `pre-merge-check` and the steward's `isDraft | not` filter.

## Non-Functional Requirements

*   **Security & Privacy:** `.github/workflows/ship-gate.yml` continues checking out `ref: main` in `policy` and `merge`, so a PR cannot alter `scripts/ship-policy.js` or `config/ship-policy.json`. Read calls continue using `GITHUB_TOKEN`; only `gh pr merge` uses `MERGE_TOKEN`.
*   **Performance & Latency:** One GraphQL query per `pre-merge-check` (at most 2–3 lightweight reads per `merge` job) and <5 ms local Node evaluation. Saves up to 12 minutes of runner time when a PR is already draft/held.
*   **Rollout & Rollback:** Standard PR merge to `main`. Rollback is a single `git revert` of the squash commit.

## Files

*   `.github/workflows/ship-gate.yml`
*   `scripts/ship-policy.js`
*   `tests/ship-policy.test.js`
*   `.changeset/ship-gate-draft-guard.md`
*   `docs/designs/2026-12-26-ship-gate-draft-guard.md`

## Detailed Implementation Plan

### Phase 1: Pre-merge evaluator, GraphQL fetcher, and CLI (`scripts/ship-policy.js`)

1. Add `PRE_MERGE_QUERY` and `MAX_THREAD_PAGES = 20`.
2. Add `unwrapPullRequest(raw)`: rejects non-objects and non-empty `raw.errors`, unwraps `raw.data.repository.pullRequest` or accepts a direct PR object.
3. Add `evaluatePreMerge(raw, options = {})` implementing every check in Technical Plan item 2:
   - Strict `expectedHeadSha` string validation.
   - Strict `state`, `isDraft`, and non-empty `headRefOid` schema check -> `action: 'error'` if missing/malformed.
   - `state !== 'OPEN'` -> `action: 'skip'`.
   - `isDraft === true` -> `action: 'skip'`.
   - Strict `labels` validation + truncation check + case-insensitive `.toLowerCase()` normalization; `policy.labels.hold` -> `action: 'skip'`.
   - `expectedHeadSha && pr.headRefOid !== expectedHeadSha` -> `action: 'skip'`.
   - `policy.labels.ownerReview`: verify active `APPROVED` review by `policy.owner` on `expectedHeadSha || pr.headRefOid`; fail closed (`action: 'error'`) if `reviews` malformed or truncated without matching approval; `action: 'skip'` if unapproved.
   - Strict `reviewThreads` validation (every node must have boolean `isResolved`) -> `openThreads > 0` returns `action: 'needs-fix'`; `hasNextPage === true` with 0 open returns `action: 'error'`; otherwise `{ ok: true, action: 'merge', reason: 'Ready to merge.', openThreads: 0 }`.
4. Add `fetchPreMergeState(prNumber, repo, options = {})` (injectable `execGh` for unit tests): loops with `threadCursor` up to `MAX_THREAD_PAGES`, short-circuiting on GraphQL `errors`, non-`OPEN`, `isDraft`, or any unresolved thread, and merging `reviewThreads.nodes` while preserving the final `pageInfo.hasNextPage`.
5. In `main()`, add `cmd === 'pre-merge-check'`:
   - Enforce mutually exclusive `--pr` vs `--stdin` and validate `--head-sha` is a string when supplied (exit `2` on usage error).
   - Wrap stdin parse / `fetchPreMergeState` in `try/catch`, outputting `{ ok: false, action: 'error', reason: err.message, openThreads: null }` on failure and exiting `0`.
   - Update usage error string to include `pre-merge-check`.
6. Export `evaluatePreMerge`, `unwrapPullRequest`, and `fetchPreMergeState`.

### Phase 2: Workflow update (`.github/workflows/ship-gate.yml`)

1. Line 16: add `converted_to_draft` to `on.pull_request.types`.
2. Lines 46–48: exclude `github.event.action == 'converted_to_draft'` from the `-fork-readonly` concurrency suffix so converting a fork PR to draft cancels an in-flight steward run.
3. Lines 191–220 (`merge` job): add the `check_pre_merge()` shell helper (two separate `PM_JSON` `node -e` extractions, zero `eval`) and invoke it before the check-wait loop, inside the `state != green` branch before adding `needs-fix`, and immediately before `gh pr merge` as specified in Technical Plan item 3.

### Phase 3: Tests and changeset

1. Update `tests/ship-policy.test.js`:
   - Update line 246 (`assert.match(wf, /reviewThreads/)`) to assert `ship-gate.yml` calls `scripts/ship-policy.js pre-merge-check`, includes `converted_to_draft` in `on.pull_request.types` and fork concurrency exclusion, and assert `scripts/ship-policy.js` contains `reviewThreads` pagination.
   - Add unit tests for `evaluatePreMerge`: open ready PR (`merge`), draft PR (`skip`), closed/merged PR (`skip`), `do-not-merge` label (`skip`, case-insensitive), `igor-review` without approval (`skip`), `igor-review` with owner approval on older commit (`skip`), `igor-review` with owner approval on `expectedHeadSha` (`merge`), `igor-review` with truncated approvals (`error`), moved `headRefOid` (`skip`), missing/null `headRefOid` (`error`), invalid non-string `expectedHeadSha` (`error`), unresolved review threads (`needs-fix`), truncated review threads (`error`), malformed thread node (`error`), truncated labels (`error`), malformed label node (`error`), GraphQL `errors` array (`error`), null/malformed payload (`error`).
   - Add unit tests for `fetchPreMergeState` pagination (2 pages of resolved threads -> `merge`; short-circuit when page 1 has unresolved thread; truncated beyond max pages -> `error`).
   - Add CLI tests for `pre-merge-check --stdin` (valid JSON, malformed JSON -> `action: 'error'` exit 0, invalid flags -> exit 2).
2. Add `.changeset/ship-gate-draft-guard.md` (`patch`).
3. Verify locally:
   - `node --test tests/ship-policy.test.js tests/design-review-gate.test.js tests/changeset-check.test.js`
   - `PR_BODY="Design-Doc: docs/designs/2026-12-26-ship-gate-draft-guard.md" node scripts/design-review-gate.js check --base origin/main --head HEAD`
   - `node scripts/pr-size-check.js --base origin/main --head HEAD`
   - `node scripts/docs-drift-check.js`
