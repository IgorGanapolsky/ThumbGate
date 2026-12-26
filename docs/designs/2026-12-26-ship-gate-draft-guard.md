# Ship gate draft and hold pre-merge guard

*   **Author:** Antigravity CTO Session
*   **Status:** Proposed (Revision 4 — closes remaining Adversarial R3 blocker and majors)
*   **Date:** 2026-12-26
*   **Brief:** [concepts_brief.md](reviews/2026-12-26-ship-gate-draft-guard/concepts_brief.md)

## Terms

*   **Ship gate (`.github/workflows/ship-gate.yml`):** Automated pull request gate with four jobs:
    *   `policy`: checks out `main` (never the PR head), runs `node scripts/ship-policy.js evaluate --pr "$PR_NUMBER"` against `config/ship-policy.json`, emits `verdict` (`auto`, `human`, or `hold`), `tests`, `head_sha`, and `owner_approval_required`, posts a sticky review comment, and updates labels via `case "$VERDICT"`: `auto` adds `routine` and removes `needs-igor`; `human` adds `needs-igor` and removes `routine`; `*` (`hold`) removes `routine`.
    *   `test`: runs when `verdict != 'hold'`; checks out `head_sha` and executes the selected test files.
    *   `flag`: runs when `test` fails on a same-repo PR; adds the `needs-fix` label so automated stewards and authors see the failure immediately.
    *   `merge`: runs when `verdict == 'auto'` and `test` succeeded on a same-repo PR (or on a `workflow_dispatch` run); checks out `main`, uses workflow env vars `PR_NUMBER`, `GH_REPO` (`github.repository`), `HEAD_SHA`, `GH_TOKEN` (`github.token`, for reads/labels), and `MERGE_TOKEN` (`secrets.GH_PAT || github.token`, used solely for `gh pr merge`), enters the **check-wait loop** (polling `node scripts/ship-policy.js checks --pr "$PR_NUMBER"` every 30 seconds up to `config/ship-policy.json`'s `checkWaitMinutes`, default 12 minutes, until external required/non-optional status checks are `green`), verifies merge preconditions, and executes `gh pr merge "$PR_NUMBER" --squash --delete-branch --match-head-commit "$HEAD_SHA"`.
*   **Control labels (`do-not-merge`, `automerge`, `igor-review`):** Maintainer labels defined in `config/ship-policy.json` (`labels.hold`, `labels.optIn`, `labels.ownerReview`). In `ship-gate.yml`'s `concurrency.group`, non-control label churn (`routine`, `needs-igor`, `needs-fix`) appends `-label-<run_id>` so the workflow's own label edits never cancel an active `test` or `merge` run, whereas control labels stay in the main `ship-gate-<PR_NUMBER>` group (`cancel-in-progress: true`) so adding `do-not-merge` or `igor-review` cancels an in-flight merge.
*   **Fork concurrency isolation & fork write guard:** Cross-repository `pull_request` / `pull_request_review` events run with a read-only `GITHUB_TOKEN`. In `ship-gate.yml`, non-control-label fork events append `-fork-readonly` to the concurrency group so a fork webhook cannot cancel a write-token run dispatched by the steward; additionally, `Post sticky review comment and labels`, `flag`, and `merge` are skipped on cross-repo `pull_request` / `pull_request_review` events (the **fork write guard**).
*   **Stale PR Steward (`.github/workflows/pr-stale-sweeper.yml`):** Hourly scheduled workflow that dispatches `ship-gate.yml` via `workflow_dispatch` (`-f pr_number="$n"`) with a write token for eligible open, non-draft fork PRs (`isCrossRepository and (.isDraft | not)`) and routine PRs waiting on check/thread updates.
*   **`igor-review` + `ownerApprovedHead`:** Unlike `do-not-merge` (which is an unconditional `hold`), `igor-review` routes a PR to `human` unless `policy.owner` (`IgorGanapolsky`) holds an active `APPROVED` review on the exact `head_sha` (`ownerApprovedHead`), in which case `evaluatePr` promotes the verdict to `auto`. Neither `ship-policy.js` nor `ship-gate.yml` ever removes `igor-review`.
*   **Repo verification gates:** `.changeset/*.md` provides release-note entries verified by `tests/changeset-check.test.js`; `scripts/design-review-gate.js` enforces Elephant-Goldfish design docs on protected paths (including `zeroThreshold` files `.github/workflows/ship-gate.yml` and `scripts/ship-policy.js`); `scripts/pr-size-check.js` enforces the 1,000-changed-line PR size limit; `scripts/docs-drift-check.js` verifies docs stay aligned with package metadata.

## Overview

When a pull request is converted to draft, closed, retargeted to a non-`main` base branch, labelled with a hold (`do-not-merge` or unapproved `igor-review`), given a `CHANGES_REQUESTED` review (or dismissed approval) by the owner, or pushed with a new commit — or when `autoMerge.enabled` is turned off on `main` — after `ship-gate`'s `policy` job has already emitted `verdict=auto`, the in-flight `merge` job currently either wastes up to 12 minutes in the check-wait loop, wrongly adds `needs-fix`, merges against stale state, or crashes when `gh pr merge` fails with `GraphQL: Pull Request is still a draft`. This design closes the gap in two layers: subscribing `.github/workflows/ship-gate.yml` to `converted_to_draft`, and adding a single-source-of-truth `pre-merge-check` command in `scripts/ship-policy.js` (with strict fail-closed validation, `latestOpinionatedReviews` checking, `owner_approval_required` enforcement, and cursor-paginated `reviewThreads`) invoked by the `merge` job before the check-wait loop, before adding `needs-fix`, and immediately before `gh pr merge`.

## Problem

On PR #6957 (`claude/post-graphics-1224`), every test and security check passed, yet `ship-gate:merge` failed permanently on commit `5e30ae23d8cd16e9f1a101527949b1f81780e25e` (run `51821945640`, job `160211460155`):

1. At `2026-12-25T17:28:17Z`, removing `do-not-merge` started `ship-gate`. `policy` evaluated the non-draft PR as `verdict=auto` and applied `routine`.
2. At `2026-12-25T17:29:21Z`, while `test` was running, the PR was converted to draft (GitHub timeline event `convert_to_draft`, Actions webhook action `converted_to_draft`).
3. `.github/workflows/ship-gate.yml` subscribes to `pull_request.types: [opened, synchronize, reopened, ready_for_review, labeled, unlabeled]` — `converted_to_draft` is missing. The in-flight run was neither cancelled nor re-evaluated to `verdict=hold` (leaving the stale `routine` label on the PR).
4. At `2026-12-25T17:30:33Z`, the `merge` job queried only `reviewThreads` (0 open threads), removed `needs-fix`, and ran `gh pr merge 6957 --squash --delete-branch --match-head-commit 5e30ae23...`, which exited `1` with `GraphQL: Pull Request is still a draft (mergePullRequest)`.

The same pre-merge race also affects PRs that are closed/merged externally, retargeted off `main`, labelled `do-not-merge` or unapproved `igor-review`, given a `CHANGES_REQUESTED` review or dismissed owner approval, or updated with a new head commit while `test` or the `merge` check-wait loop is running, and can cause `merge` to misapply `needs-fix` on a drafted or held PR when `state != green`.

## Goals

*   Converting a same-repo PR to draft cancels any in-flight `ship-gate` run via `ship-gate-<PR_NUMBER>` and re-runs `policy` so it emits `verdict=hold` and removes `routine`. Converting a fork PR to draft cancels any in-flight steward-dispatched run for that same PR (while keeping the fork write guard intact).
*   `scripts/ship-policy.js` owns the live pre-merge GraphQL query and decision logic (`evaluatePreMerge` + `fetchPreMergeState` + `pre-merge-check`), eliminating duplicate GraphQL queries in YAML.
*   Preserve owner-approved auto-merge while respecting `CHANGES_REQUESTED`, dismissed approvals, and `autoMerge.enabled === false`: `do-not-merge` always skips; if `policy.owner`'s latest opinionated review is `CHANGES_REQUESTED`, always skip; if `policy.labels.ownerReview` is configured and present, or `policy.autoMerge.enabled === false`, or `owner_approval_required` was set by `policy` (when `ownerApprovedHead` overrode `reasons`), skip unless `policy.owner`'s latest opinionated review is `APPROVED` on the tested `head_sha`.
*   Guard against base-branch retargeting (`baseRefName !== policy.base`), moved `headRefOid`, draft state, and non-`OPEN` state before entering the check-wait loop (avoiding up to 12 minutes of wasted waiting when already ineligible at `merge` start), before applying `needs-fix`, and immediately before `gh pr merge`.
*   Paginate `reviewThreads` cleanly so a PR with >100 resolved threads is evaluated accurately rather than falsely trapped in `needs-fix`.
*   Fail closed (`action: 'error'`, job exits `1`, never merges) on GraphQL `errors`, transport/auth failures, missing/malformed fields or connection `pageInfo` flags (`state`, `isDraft`, `baseRefName`, `headRefOid`, `labels`, `latestOpinionatedReviews`, `reviewThreads`), stalled/repeating pagination cursors, or unverified pagination truncation.

## Non-Goals

*   Adding any new GitHub Actions workflow.
*   Changing `config/ship-policy.json` schema, labels, or branch-protection rules.
*   Auto-marking draft PRs ready or auto-merging draft PRs.
*   Subscribing `ship-gate.yml` to `pull_request.types: closed` or `edited` (would trigger a `policy` runner on every merged/closed PR or PR description edit; `pre-merge-check` guards closed and retargeted PRs before and after the check-wait loop).

## Critical User Journeys (CUJs)

### CUJ 1: Same-repo PR converted to draft while `ship-gate` is in flight

*   **Given**: A routine same-repo PR has `ship-gate` running in `test` or waiting in `merge`.
*   **When**: An author or coordinator converts the PR to draft.
*   **Then**: GitHub fires `pull_request` (`converted_to_draft`), cancelling the in-flight run under `ship-gate-<PR_NUMBER>`. The new `policy` job computes `verdict=hold`, removes `routine`, and skips `test`, `flag`, and `merge`. Even if `merge` runs before cancellation completes, `pre-merge-check` sees `isDraft: true`, returns `action: 'skip'`, logs a `::warning::`, does not add `needs-fix`, and exits `0`.

### CUJ 2: Owner-approved `igor-review` PR auto-merges, while `CHANGES_REQUESTED` stops merge

*   **Given**: A PR is labelled `igor-review` (which `ship-gate` never removes) and `IgorGanapolsky`'s latest opinionated review is `APPROVED` on `HEAD_SHA`, so `policy` emits `verdict=auto` and `test` passes.
*   **When**: `merge` runs `pre-merge-check --pr "$PR_NUMBER" --repo "$GH_REPO" --head-sha "$HEAD_SHA"`.
*   **Then**: `evaluatePreMerge` verifies `policy.owner`'s latest opinionated review is `APPROVED` on `HEAD_SHA`, returns `{ ok: true, action: 'merge' }`, removes `needs-fix`, and runs `gh pr merge --squash --delete-branch --match-head-commit "$HEAD_SHA"`. If `policy.owner` subsequently submits `CHANGES_REQUESTED` (with or without `igor-review`), or if `igor-review` is present without an active `APPROVED` review on `HEAD_SHA`, `evaluatePreMerge` returns `action: 'skip'` and does not merge.

### CUJ 3: Unresolved review threads, >100 resolved threads, or malformed GraphQL state

*   **Given**: A routine PR reaches `merge` with green checks.
*   **When**:
    *   At least one review thread is unresolved -> `pre-merge-check` returns `action: 'needs-fix'`; `merge` logs `::warning::`, adds `needs-fix`, and exits `0`.
    *   The PR has 120 historical review threads, all resolved -> `fetchPreMergeState` paginates `reviewThreads` using `-f threadCursor=...`, updates top-level PR fields from the latest page, finds `0` unresolved threads, and returns `action: 'merge'`.
    *   The GraphQL response contains `errors`, fails transport, or omits `state` / `isDraft` / `baseRefName` / `headRefOid` -> `pre-merge-check` returns `action: 'error'`; `merge` logs a sanitized single-line `::error::` and exits `1` without merging.

### CUJ 4: PR converted to draft, retargeted, or held after `policy` emitted `verdict=auto`

*   **Given**: `policy` emitted `verdict=auto`, and while `test` ran (or during the check-wait loop) the PR was converted to draft, closed, retargeted off `main`, or labelled `do-not-merge`.
*   **When**: Step `[1]` (pre-loop `pre-merge-check`) runs before the check-wait loop — or Step `[2]` runs inside the `state != green` branch after a mid-loop change.
*   **Then**: `pre-merge-check` returns `action: 'skip'`, logging a `::warning::` and exiting `0` cleanly without adding `needs-fix` (and at Step `[1]`, without entering the 12-minute check-wait loop).

## Technical Plan (Architecture)

```text
pull_request (converted_to_draft)
   └─► concurrency: ship-gate-<PR> (cancel-in-progress: true)
          └─► policy (on main) ─► evaluatePr (isDraft=true) ─► verdict=hold
                 ├─► same-repo: posts hold comment, removes routine
                 └─► fork: cancels in-flight steward run; fork write guard skips mutations

merge job (on main, verdict == 'auto' && test == 'success')
   ├─► [1] check_pre_merge (before check-wait loop)
   │        ├─► merge | needs-fix ─► continue to check-wait loop (allows threads to resolve while checks finish)
   │        ├─► skip              ─► ::warning::, exit 0 (no wait, no needs-fix)
   │        └─► * (error / other) ─► ::error::, exit 1 (fail closed)
   ├─► [2] check-wait loop (up to checkWaitMinutes)
   │        └─► if state != green:
   │               check_pre_merge
   │               ├─► skip              ─► ::warning::, exit 0 (no needs-fix)
   │               ├─► merge | needs-fix ─► ::warning:: Checks are $state, add needs-fix, exit 0
   │               └─► * (error / other) ─► ::error::, exit 1 (fail closed)
   └─► [3] check_pre_merge (after checks == green, immediately before gh pr merge)
            ├─► merge             ─► remove needs-fix, gh pr merge --match-head-commit "$HEAD_SHA"
            ├─► skip              ─► ::warning::, exit 0 (no needs-fix, no merge)
            ├─► needs-fix         ─► ::warning::, add needs-fix, exit 0
            └─► * (error / other) ─► ::error::, exit 1 (fail closed)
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

### 2. Pure evaluator, GraphQL fetcher, and CLI (`scripts/ship-policy.js`)

*   `buildEvaluation(pr, files, policy, options = {})` (existing function): add `owner_approval_required: String(result.verdict === 'auto' && result.reasons.length > 0)` to `outputs` (true iff `evaluatePr` promoted `human` -> `auto` solely via `ownerApprovedHead`). Expose `owner_approval_required: ${{ steps.eval.outputs.owner_approval_required }}` on the `policy` job in `.github/workflows/ship-gate.yml`.
*   Helper `isPlainObject(v)`: `v !== null && typeof v === 'object' && !Array.isArray(v)`.
*   Helper `sanitizeReason(text, maxLen = 500)`: converts to string, collapses `\r` / `\n` / runs of whitespace to single spaces, replaces `::` with `: :` (preventing accidental GitHub Actions workflow commands in `::error::` / `::warning::`), trims, and slices to `maxLen`.
*   Helper `readConnection(conn, { requireHasNext = false, requireHasPrevious = false } = {})`: accepts either a bare Array (for lightweight unit-test fixtures, returning `{ nodes: conn, hasNextPage: false, hasPreviousPage: false }`) or a GraphQL connection plain object `{ nodes, pageInfo }`. For connection objects, requires `Array.isArray(conn.nodes)` and `isPlainObject(conn.pageInfo)`, and requires `typeof conn.pageInfo.hasNextPage === 'boolean'` when `requireHasNext` (and whenever `hasNextPage` is defined) and `typeof conn.pageInfo.hasPreviousPage === 'boolean'` when `requireHasPrevious` (and whenever `hasPreviousPage` is defined); returns `null` (fail closed) on any violation.
*   `unwrapPullRequest(raw)`:
    *   Rejects `!isPlainObject(raw)` -> `{ error: 'Malformed pull request state payload.' }`.
    *   Rejects `Array.isArray(raw.errors) && raw.errors.length > 0` -> `{ error: 'GraphQL response contained errors.' }`.
    *   Accepts `{ data: { repository: { pullRequest } } }` (requiring `isPlainObject(pullRequest)`) or a direct PR plain object (when `'data' in raw` is false). Returns `{ pr }` or `{ error: 'Malformed pull request state payload.' }`.
*   `evaluatePreMerge(raw, options = {})`:
    *   Every returned object's `reason` is passed through `sanitizeReason(reason)` so all paths (`merge`, `skip`, `needs-fix`, `error`, including `--stdin`) emit single-line, `::`-escaped, <=500-char strings.
    *   `policy = options.policy === undefined ? loadPolicy() : options.policy`; if `!isPlainObject(policy)`, return `{ ok: false, action: 'error', reason: 'Malformed ship policy.', openThreads: null }` (never silently falls back on a malformed caller-supplied policy).
    *   `requireOwnerApproval = Boolean(options.requireOwnerApproval)`.
    *   If `options.expectedHeadSha !== undefined && (typeof options.expectedHeadSha !== 'string' || !options.expectedHeadSha.trim())`, return `{ ok: false, action: 'error', reason: 'Invalid expectedHeadSha option.', openThreads: null }`.
    *   Unwrap `raw`; on error or if `!['OPEN', 'CLOSED', 'MERGED'].includes(pr.state) || typeof pr.isDraft !== 'boolean' || typeof pr.baseRefName !== 'string' || !pr.baseRefName || typeof pr.headRefOid !== 'string' || !pr.headRefOid`, return `{ ok: false, action: 'error', reason: 'Malformed pull request state payload.', openThreads: null }`.
    *   If `pr.state !== 'OPEN'`, return `{ ok: false, action: 'skip', reason: \`PR state is ${pr.state}, not OPEN.\`, openThreads: 0 }`.
    *   If `pr.isDraft === true`, return `{ ok: false, action: 'skip', reason: 'PR is a draft.', openThreads: 0 }`.
    *   Check base branch: `expectedBase = policy.base || 'main'`; if `pr.baseRefName !== expectedBase`, return `{ ok: false, action: 'skip', reason: \`PR targets ${pr.baseRefName}, not ${expectedBase}.\`, openThreads: 0 }`.
    *   Validate `pr.labels` via `readConnection(pr.labels, { requireHasNext: true })`. If null, if `hasNextPage === true`, or if any entry is neither a non-empty string nor a plain object with non-empty string `name`, return `{ ok: false, action: 'error', reason: 'Could not read full label list.', openThreads: null }`.
    *   Normalize label names with `.toLowerCase()` into a `Set` (note: `evaluatePr` and `ship-gate.yml` compare label names case-sensitively; `.toLowerCase()` in `evaluatePreMerge` hardens against case-only label edits on GitHub, where labels are case-insensitive).
    *   Read `holdLabel = policy.labels && typeof policy.labels.hold === 'string' && policy.labels.hold ? policy.labels.hold.toLowerCase() : 'do-not-merge'`. If `labelSet.has(holdLabel)`, return `{ ok: false, action: 'skip', reason: \`Labelled ${holdLabel}.\`, openThreads: 0 }`.
    *   If `options.expectedHeadSha && pr.headRefOid !== options.expectedHeadSha`, return `{ ok: false, action: 'skip', reason: \`Head commit moved from ${options.expectedHeadSha.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)}.\`, openThreads: 0 }`.
    *   Validate `pr.latestOpinionatedReviews` via `readConnection(pr.latestOpinionatedReviews, { requireHasPrevious: true })`. If null or any node is not a plain object with non-empty string `state`, return `{ ok: false, action: 'error', reason: 'Could not read latest opinionated reviews.', openThreads: null }`.
    *   Find `owner = (policy.owner || 'IgorGanapolsky').toLowerCase()`'s entry in `latestOpinionatedReviews` (`r.author && typeof r.author.login === 'string' && r.author.login.toLowerCase() === owner`):
        *   **Unconditional truncation check:** If `!ownerReview && (reviewsConn.hasPreviousPage || reviewsConn.hasNextPage)`, fail closed: `{ ok: false, action: 'error', reason: 'Review list truncated; cannot verify owner review state.', openThreads: null }`. (Protects both `CHANGES_REQUESTED` detection and `ownerApprovedHead` verification even when `igor-review` is absent.)
        *   If `ownerReview && ownerReview.state === 'CHANGES_REQUESTED'`, return `{ ok: false, action: 'skip', reason: 'Owner requested changes.', openThreads: 0 }` (applies on every PR regardless of `igor-review`).
        *   Compute `targetSha = options.expectedHeadSha || pr.headRefOid` and `approvedHead = Boolean(ownerReview && ownerReview.state === 'APPROVED' && ownerReview.commit && ownerReview.commit.oid === targetSha)`.
        *   Check `ownerLabel = policy.labels && typeof policy.labels.ownerReview === 'string' && policy.labels.ownerReview ? policy.labels.ownerReview.toLowerCase() : ''` (matching `evaluatePr`, falsy `policy.labels.ownerReview` disables the owner-review label check).
        *   Check `autoMergeDisabled = Boolean(policy.autoMerge && policy.autoMerge.enabled === false)`.
        *   If `(ownerLabel && labelSet.has(ownerLabel)) || requireOwnerApproval || autoMergeDisabled`:
            *   If `!approvedHead`, return `{ ok: false, action: 'skip', reason: autoMergeDisabled ? 'Auto-merge is switched off without owner approval on head.' : (ownerLabel && labelSet.has(ownerLabel) ? \`Labelled ${ownerLabel} without owner approval on ${targetSha.slice(0, 7)}.\` : \`Owner approval required on ${targetSha.slice(0, 7)}.\`), openThreads: 0 }`.
    *   Validate `pr.reviewThreads` via `readConnection(pr.reviewThreads, { requireHasNext: true })`. If null or any node is not a plain object with `typeof t.isResolved === 'boolean'`, return `{ ok: false, action: 'error', reason: 'Could not read review threads.', openThreads: null }`.
    *   Count `openThreads = threadsConn.nodes.filter((t) => t.isResolved === false).length`.
    *   If `openThreads > 0`, return `{ ok: false, action: 'needs-fix', reason: \`${openThreads} review thread(s) open.\`, openThreads }`.
    *   If `threadsConn.hasNextPage === true`, return `{ ok: false, action: 'error', reason: 'Review thread list truncated; cannot confirm all threads are resolved.', openThreads: null }`.
    *   Return `{ ok: true, action: 'merge', reason: 'Ready to merge.', openThreads: 0 }`.
*   `fetchPreMergeState(prNumber, repo, options = {})`:
    *   `options`: `{ execGh = gh, maxPages = MAX_THREAD_PAGES }`, where `execGh(args)` takes a `gh` argument array and returns stdout string (defaulting to the module's existing `gh()` helper). Validates `Number.isInteger(maxPages) && maxPages >= 1` (throws on invalid `maxPages`).
    *   Validates `prNumber` matches `/^[1-9]\d*$/` and `repo` matches `/^[^/\s]+\/[^/\s]+$/` (throws on invalid input).
    *   GraphQL query (`PRE_MERGE_QUERY`):
        ```graphql
        query($owner:String!,$name:String!,$n:Int!,$threadCursor:String){
          repository(owner:$owner,name:$name){
            pullRequest(number:$n){
              state isDraft baseRefName headRefOid
              labels(first:100){nodes{name} pageInfo{hasNextPage}}
              latestOpinionatedReviews(last:100){nodes{state author{login} commit{oid}} pageInfo{hasPreviousPage}}
              reviewThreads(first:100,after:$threadCursor){nodes{isResolved} pageInfo{hasNextPage endCursor}}
            }
          }
        }
        ```
    *   Argument passing: `-f query=...`, `-f owner=...`, `-f name=...`, `-F n=<prNumber>`, and `-f threadCursor=<cursor>` **only** on page 2+ (omitted on page 1; never `-F` for string variables, avoiding `gh` coercion).
    *   **Page-merge contract:**
        *   Maintain `seenCursors = new Set()`.
        *   On every page, parse JSON; if `!isPlainObject(page)` or `(Array.isArray(page.errors) && page.errors.length > 0)` or `!isPlainObject(page.data?.repository?.pullRequest)`, return `page` immediately so `evaluatePreMerge` fails closed with `action: 'error'`.
        *   Validate `pagePr.reviewThreads` is a plain object with `Array.isArray(nodes)` and `isPlainObject(pageInfo)` and `typeof pageInfo.hasNextPage === 'boolean'`; if not, return `page` immediately so `evaluatePreMerge` fails closed.
        *   Overwrite the accumulated PR snapshot's `state`, `isDraft`, `baseRefName`, `headRefOid`, `labels`, and `latestOpinionatedReviews` from the **latest** page on every iteration (so a mid-pagination draft/label/review/head transition is never lost).
        *   Append `pagePr.reviewThreads.nodes` and update `pageInfo`.
        *   Short-circuit immediately if `pagePr.state !== 'OPEN'`, `pagePr.isDraft === true`, or any thread satisfies `isPlainObject(t) && t.isResolved === false`.
        *   If `pageInfo.hasNextPage` is true: if `!endCursor || typeof endCursor !== 'string' || seenCursors.has(endCursor)`, stop immediately keeping `hasNextPage: true` (fail closed instead of looping or oscillating). Otherwise add `endCursor` to `seenCursors` and continue up to `maxPages` (`20` = 2,000 threads).
*   CLI subcommand `pre-merge-check`:
    *   Usage (also added to top-of-file JSDoc and `main()` usage line):
        `node scripts/ship-policy.js pre-merge-check (--pr <N> [--repo <o/r>] | --stdin) [--head-sha <sha>] [--require-owner-approval] [--policy <file>]`
    *   `--repo` defaults to `process.env.GITHUB_REPOSITORY || 'IgorGanapolsky/ThumbGate'`, matching `evaluate` and `checks`.
    *   Argument validation (recall `parseArgs` sets a flag with no following value to boolean `true`, and attaches a following non-`--` token as a string): requires no extra positional arguments (`args._.length === 1`), strictly one of `--pr` (string matching `/^[1-9]\d*$/`) or `--stdin` (`true`), `--repo` (if provided) string matching `/^[^/\s]+\/[^/\s]+$/`, `--head-sha` (if provided) non-empty non-whitespace string, `--policy` (if provided) non-empty non-whitespace string, and `--require-owner-approval` either `undefined` or `true`. Invalid flags print usage to stderr and exit `2`.
    *   Error contract: for `pre-merge-check`, policy loading, stdin parsing, and `fetchPreMergeState` run inside `try/catch`; any runtime/transport/JSON/policy error is caught, its message sanitized via `sanitizeReason`, printed as `{"ok":false,"action":"error","reason":"...","openThreads":null}` to stdout, and exited with `0` so the workflow shell reads `pm_action` and emits a structured `::error::` before exiting `1`. Note that an invalid-flag exit `2` or pre-`try/catch` crash still aborts the workflow shell under `set -euo pipefail` (fail closed, without an extra `::error::` line). Documented explicitly in JSDoc so non-workflow callers know to inspect `.ok`/`.action`, not only `$?`.

### 3. Safe shell invocation in `.github/workflows/ship-gate.yml`

*   In `policy`: add `owner_approval_required: ${{ steps.eval.outputs.owner_approval_required }}` to `jobs.policy.outputs`.
*   In `merge`: pass `OWNER_APPROVAL_REQUIRED: ${{ needs.policy.outputs.owner_approval_required }}` in step `env`, and define `check_pre_merge()` passing `$pm_json` via **stdin** to a single Node invocation (zero `eval`, zero `PM_JSON` env-var `E2BIG` risk, zero IFS splitting, explicit `if` guard for `set -e`):
    ```bash
    check_pre_merge() {
      local req_flag=()
      if [ "${OWNER_APPROVAL_REQUIRED:-false}" = "true" ]; then
        req_flag=(--require-owner-approval)
      fi
      pm_json="$(node scripts/ship-policy.js pre-merge-check --pr "$PR_NUMBER" --repo "$GH_REPO" --head-sha "$HEAD_SHA" "${req_flag[@]}")"
      {
        IFS= read -r pm_action || true
        IFS= read -r pm_reason || true
      } < <(printf '%s' "$pm_json" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(`${d.action || ""}\n${d.reason || ""}\n`);')
    }
    ```
*   Step `[1]` (before check-wait loop):
    *   `merge|needs-fix)`: continue into the check-wait loop (on `needs-fix`, continuing allows authors/reviewers to resolve open threads while CI checks are still finishing instead of prematurely adding `needs-fix`).
    *   `skip)`: `echo "::warning::$pm_reason Skipping merge."`, `exit 0`.
    *   `*)`: `echo "::error::Pre-merge check failed: $pm_reason"`, `exit 1`.
*   Step `[2]` (inside `if [ "$state" != green ]; then`):
    *   Call `check_pre_merge`:
    *   `skip)`: `echo "::warning::$pm_reason Skipping merge."`, `exit 0` (no `needs-fix`).
    *   `merge|needs-fix)`: keep existing `echo "::warning::Checks are $state. Not merging. The steward picks this up."`, `gh pr edit "$PR_NUMBER" --add-label needs-fix || true`, `exit 0`.
    *   `*)`: `echo "::error::Pre-merge check failed: $pm_reason"`, `exit 1`.
*   Step `[3]` (after `state == green`, immediately before `gh pr merge`):
    *   Call `check_pre_merge`:
    *   `merge)`: remove `needs-fix`, run `GH_TOKEN="$MERGE_TOKEN" gh pr merge "$PR_NUMBER" --squash --delete-branch --match-head-commit "$HEAD_SHA"`.
    *   `needs-fix)`: `echo "::warning::$pm_reason Not merging until they are answered."`, `gh pr edit "$PR_NUMBER" --add-label needs-fix || true`, `exit 0`.
    *   `skip)`: `echo "::warning::$pm_reason Skipping merge."`, `exit 0`.
    *   `*)`: `echo "::error::Pre-merge check failed: $pm_reason"`, `exit 1`.

## Alternatives Considered

### Alternative A: Keep the GraphQL query in `.github/workflows/ship-gate.yml` and pipe into `ship-policy.js --stdin`

*   **Pros**: Keeps GraphQL visible directly in the YAML file.
*   **Cons**: Duplicates GraphQL ownership outside `scripts/ship-policy.js` (unlike `evaluate` and `checks`), prevents cursor pagination for >100 review threads in clean Node code, and causes `set -euo pipefail` to abort the pipeline before structured `action: 'error'` handling runs if `gh api graphql` fails.
*   **Reason for Rejection**: Rejected by author — owning the GraphQL fetch and pagination inside `scripts/ship-policy.js` matches `evaluate` and `checks`, supports clean pagination, and preserves fail-closed structured output while keeping `--stdin` for offline tests.

### Alternative B: Query `reviews(states:[APPROVED], last:100)` instead of `latestOpinionatedReviews`

*   **Pros**: Lists every historical approval directly.
*   **Cons**: In GitHub GraphQL, a later `CHANGES_REQUESTED` review does not mutate an earlier `APPROVED` review's `state`, so filtering to `APPROVED` fails open after the owner requests changes on the same commit.
*   **Reason for Rejection**: Rejected by author (caught in adversarial review) — `latestOpinionatedReviews(last:100)` returns each reviewer's single current opinionated state (`APPROVED`, `CHANGES_REQUESTED`, or `DISMISSED`).

### Alternative C: Add only `converted_to_draft` without a pre-merge guard

*   **Pros**: Single-line YAML edit.
*   **Cons**: Leaves the timing window between `policy` and `gh pr merge` open, does not guard PRs drafted/held during `test`, and lets `merge` misapply `needs-fix` on drafted PRs while checks are pending.
*   **Reason for Rejection**: Rejected by author — defense in depth closes both the trigger gap and the pre-merge race.

### Alternative D: Also add `closed` or `edited` to `on.pull_request.types`

*   **Pros**: Cancels in-flight `test`/`merge` jobs immediately upon PR close/merge or base-branch edit.
*   **Cons**: Fires a `policy` runner on every merged/closed PR and every title/body edit in the repository, burning Actions concurrency and requiring guards against commenting on closed PRs.
*   **Reason for Rejection**: Rejected by author — `pre-merge-check` already catches closed/merged and retargeted PRs before and after the check-wait loop without triggering extra runs on every merge or body edit.

## Risks & Mitigations

*   **Residual TOCTOU window (1–2 seconds between `pre-merge-check` and `gh pr merge`):** No client-side check can eliminate a concurrent mutation arriving after the GraphQL read and before `mergePullRequest`. Mitigations:
    *   Head-SHA races are closed server-side by `--match-head-commit "$HEAD_SHA"`.
    *   Draft/closed races are rejected server-side by GitHub's `mergePullRequest` mutation (never merges an unintended draft/closed PR; in that rare 1–2 s window `gh pr merge` still fails safely).
    *   `do-not-merge` / `igor-review` labels and `CHANGES_REQUESTED` / `DISMISSED` reviews are not enforced server-side by GitHub on repos without required-review rules; `concurrency.group` cancels in-flight runs on same-repo control labels and reviews, and `pre-merge-check` (with `--require-owner-approval` when `policy` relied on `ownerApprovedHead`) checks them right before merge.
*   **Fork `converted_to_draft` behavior and trust boundary:** Allowing a fork PR's `converted_to_draft` action into `ship-gate-<PR_NUMBER>` lets the fork author cancel an in-flight steward run only for their own PR number; the fork write guard still prevents any write step (`Post sticky review comment and labels`, `flag`, `merge`) from executing with untrusted input. Because the fork write guard skips removing `routine`, a drafted fork PR may keep the `routine` label until re-evaluated, but the Stale PR Steward filters `isCrossRepository and (.isDraft | not)` and will not re-dispatch a drafted fork PR, and `pre-merge-check` skips drafts, owner `CHANGES_REQUESTED`, and dismissed owner approvals.
*   **Pagination ceilings:** `fetchPreMergeState` paginates `reviewThreads` up to 20 pages (2,000 threads); `labels` and `latestOpinionatedReviews` fetch up to 100 entries. If any limit is exceeded when needed for a decision (including >100 opinionated reviewers when owner is absent, or a stalled/repeating cursor), `evaluatePreMerge` fails closed (`action: 'error'`) rather than merging blindly.
*   **Transient GitHub API / GraphQL errors:** Caught in `pre-merge-check`, sanitized to <=500 chars single-line with `::` escaped, returned as `action: 'error'`, causing `merge` to emit `::error::` and exit `1` without merging (fail closed).

## Accepted trade-offs

*   `fetchPr` and `evaluatePr` (`scripts/ship-policy.js` lines 143–235, 377–380) do not inspect `CHANGES_REQUESTED` reviews (and still use REST `reviews.some(...)` for `ownerApprovedHead`). Therefore, if the owner submits `CHANGES_REQUESTED` on a routine PR without also applying `do-not-merge` or `igor-review`, `policy` keeps `verdict=auto` and `routine`, `test` runs, `merge`'s `pre-merge-check` safely skips the merge (`Owner requested changes`), and the hourly Stale PR Steward will re-dispatch that PR until `do-not-merge`/`igor-review` is added or the PR is updated. Aligning `fetchPr`/`evaluatePr` with `latestOpinionatedReviews` (so `policy` moves `CHANGES_REQUESTED` PRs to `human`/`needs-igor` and removes `routine`) is tracked as a scoped follow-up.
*   Similarly, in `evaluatePr` (lines 168, 222–225), `pr.base !== policy.base` can be overridden by `ownerApprovedHead`, whereas `evaluatePreMerge` intentionally refuses to auto-merge non-`main` PRs under `main`'s policy (returning `action: 'skip'`). Making non-`main` base non-overridable in `evaluatePr` is tracked in the same follow-up.
*   If a PR is closed or merged externally *after* Step `[1]` while an expected check stays `pending`, the check-wait loop will finish waiting (up to `checkWaitMinutes`) before Step `[2]` skips cleanly; this avoids triggering a `policy` run on every normal PR merge (`closed` event).
*   `converted_to_draft` does not erase an older failed check run from a previous push, but it triggers a fresh `policy` run on the same head SHA that transitions to `hold`, removes `routine` (on same-repo PRs), and skips `merge`.
*   A fork PR converted to draft retains its `routine` label until re-opened/re-evaluated because fork events have a read-only token; safety is preserved by `pre-merge-check` and the steward's `isDraft | not` filter.

## Non-Functional Requirements

*   **Security & Privacy:** `.github/workflows/ship-gate.yml` continues checking out `ref: main` in `policy` and `merge`, so a PR cannot alter `scripts/ship-policy.js` or `config/ship-policy.json`. Read calls continue using `GITHUB_TOKEN`; only `gh pr merge` uses `MERGE_TOKEN`.
*   **Performance & Latency:** One GraphQL query per `pre-merge-check` (typically 2 lightweight reads per `merge` job) and <5 ms local Node evaluation. Saves up to 12 minutes of runner time when a PR is already draft/held/retargeted at `merge` start.
*   **Rollout & Rollback:** Standard PR merge to `main`. Rollback is a single `git revert` of the squash commit.

## Files

*   `.github/workflows/ship-gate.yml`
*   `scripts/ship-policy.js`
*   `tests/ship-policy.test.js`
*   `.changeset/ship-gate-draft-guard.md`
*   `docs/designs/2026-12-26-ship-gate-draft-guard.md`

## Detailed Implementation Plan

### Phase 1: Pre-merge evaluator, GraphQL fetcher, and CLI (`scripts/ship-policy.js`)

1. Update top-of-file JSDoc CLI list and `main()` usage message to include `pre-merge-check` and document its JSON-on-stdout error contract.
2. Update `buildEvaluation` to emit `owner_approval_required: String(result.verdict === 'auto' && result.reasons.length > 0)` in `outputs`.
3. Add `PRE_MERGE_QUERY`, `MAX_THREAD_PAGES = 20`, `isPlainObject(v)`, `readConnection(conn, opts)`, and `sanitizeReason(text, maxLen = 500)`.
4. Add `unwrapPullRequest(raw)` and `evaluatePreMerge(raw, options = {})` implementing every check in Technical Plan item 2 (strict `policy` validation without silent fallback, `['OPEN', 'CLOSED', 'MERGED']` state check, `isDraft`, `baseRefName`, `headRefOid`, `labels`, `latestOpinionatedReviews` with unconditional truncation check when `!ownerReview`, owner `CHANGES_REQUESTED`, `ownerReview` / `requireOwnerApproval` / `autoMerge.enabled === false` requiring `APPROVED` on `targetSha`, `reviewThreads`, strict connection `pageInfo` boolean checks, and `sanitizeReason` on every emitted `reason`).
5. Add `fetchPreMergeState(prNumber, repo, options = {})` validating `maxPages` (`>= 1` integer), `prNumber`, and `repo`, implementing cursor pagination with `-f` string vars, `-F n=...`, latest-page top-level field replacement, immediate error return, `pageInfo.hasNextPage` boolean check, `seenCursors` cycle guard, and null-safe short-circuiting on non-`OPEN` / `isDraft` / unresolved thread.
6. In `main()`, handle `cmd === 'pre-merge-check'` before generic `loadPolicy` throw path (so policy load failures also emit sanitized JSON `action: 'error'`), validate no extra positional args, mutually exclusive `--pr` / `--stdin`, `--repo`, non-whitespace `--head-sha`, boolean-only `--require-owner-approval`, and non-whitespace `--policy` (exiting `2` on invalid flags), and emit single-line JSON `{ ok, action, reason, openThreads }`.
7. Export `evaluatePreMerge`, `unwrapPullRequest`, `fetchPreMergeState`, and `sanitizeReason`.

### Phase 2: Workflow update (`.github/workflows/ship-gate.yml`)

1. Line 16: add `converted_to_draft` to `on.pull_request.types`.
2. Lines 46–48: exclude `github.event.action == 'converted_to_draft'` from the `-fork-readonly` concurrency suffix.
3. Expose `owner_approval_required` in `jobs.policy.outputs` and pass `OWNER_APPROVAL_REQUIRED` into `jobs.merge` step `env`.
4. Lines 191–220 (`merge` job): add `check_pre_merge()` (explicit `if` guard for `req_flag`, single stdin-fed `node -e` process, zero `eval`, zero `PM_JSON` env var) and invoke it with exhaustive `case "$pm_action"` (fail-closed `*` -> `::error::` + `exit 1`) at Steps `[1]`, `[2]`, and `[3]` as specified in Technical Plan item 3.

### Phase 3: Tests and changeset

1. Update `tests/ship-policy.test.js`:
   - Update line 246 (`assert.match(wf, /reviewThreads/)`) to assert `ship-gate.yml` calls `scripts/ship-policy.js pre-merge-check`, includes `converted_to_draft` in `on.pull_request.types` and fork concurrency exclusion, propagates `owner_approval_required`, and uses stdin (not `PM_JSON=` env var); assert `scripts/ship-policy.js` contains `reviewThreads` pagination and `latestOpinionatedReviews`.
   - Add unit tests for `buildEvaluation` `owner_approval_required` output (`true` when `ownerApprovedHead` overrides reasons, `false` for normal routine PR).
   - Add unit tests for `evaluatePreMerge`: open ready PR (`merge`), draft (`skip`), closed/merged (`skip`), empty/unknown `state` (`error`), malformed non-object `options.policy` (`error`, no silent fallback), retargeted `baseRefName` (`skip`), missing `baseRefName` (`error`), `do-not-merge` label (`skip`, case-insensitive), owner `CHANGES_REQUESTED` with and without `igor-review` (`skip`), unconditional truncated `latestOpinionatedReviews` without `igor-review` (owner absent -> `error`, owner present `CHANGES_REQUESTED` -> `skip`, owner present `APPROVED` -> `merge`), `igor-review` without approval (`skip`), `igor-review` with owner `APPROVED` on older commit (`skip`), `igor-review` with owner `APPROVED` on `expectedHeadSha` (`merge`), `requireOwnerApproval: true` with dismissed approval (`skip`) vs `APPROVED` on head (`merge`), `policy.autoMerge.enabled === false` without owner approval (`skip`) vs with owner approval (`merge`), missing/non-boolean connection `pageInfo` flags (`error`), missing review `state` (`error`), falsy `policy.labels.ownerReview` disables owner-review label check, moved `headRefOid` (`skip`), missing/null `headRefOid` (`error`), invalid non-string or whitespace `expectedHeadSha` (`error`), unresolved review threads (`needs-fix`), truncated review threads (`error`), malformed thread/label/review nodes (`error`), truncated labels (`error`), GraphQL `errors` array (`error`), null/array/malformed payload (`error`), and `sanitizeReason` applied to interpolated `baseRefName`/`label` reasons.
   - Add unit tests for `fetchPreMergeState`: 2-page resolved thread pagination (`merge`), mid-pagination draft/label transition on page 2 overwrites page 1 (`skip`), page 2 GraphQL `errors` returns raw error payload (`error`), oscillating/repeated `endCursor` fails closed (`error`), malformed `pageInfo` fails closed (`error`), invalid `maxPages <= 0` throws, null thread node does not throw in short-circuit check (`error`), page 1 omits `threadCursor` and uses `-f` for string vars and `-F` for `n`, short-circuit on page 1 unresolved thread.
   - Add unit tests for `sanitizeReason` (newlines collapsed, `::` neutralized, capped at 500 chars) and CLI `pre-merge-check --stdin` (valid JSON, malformed JSON -> `action: 'error'` exit 0, invalid flags / whitespace `--head-sha` / bare `--policy` / `--require-owner-approval false` / extra positional arg -> exit 2).
2. Add `.changeset/ship-gate-draft-guard.md` (`patch`).
3. Verify locally:
   - `node --test tests/ship-policy.test.js tests/design-review-gate.test.js tests/changeset-check.test.js`
   - `PR_BODY="Design-Doc: docs/designs/2026-12-26-ship-gate-draft-guard.md" node scripts/design-review-gate.js check --base origin/main --head HEAD`
   - `node scripts/pr-size-check.js --base origin/main --head HEAD`
   - `node scripts/docs-drift-check.js`

<!-- design-review
verdict: GO
doc_sha256: 82637a46dab594354a8cf7c896186bf53125ae3dab1f6afbacdd5e08b0edb695
author_run: 3e33e834-63d0-4b85-a6a3-93b18bd22f81
stamped_at: 2026-12-26T03:18:44Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-26-ship-gate-draft-guard/comprehension.md
report_sha256 comprehension: fa5a0f068d4f636466e22fe7650e917d9911c1f8fd472c7a4f44d6b81425373c
review adversarial: docs/designs/reviews/2026-12-26-ship-gate-draft-guard/adversarial.md
report_sha256 adversarial: 2c3089d888a34b3e1bc45ad893b134cc66fb4f6c72a5e7b2356964e7dfe123ea
review readiness: docs/designs/reviews/2026-12-26-ship-gate-draft-guard/readiness.md
report_sha256 readiness: ab8fba9a195be6b52ea1dbebfc21470e1e97db7bf1d587b5a0781cb1f9e17926
-->
