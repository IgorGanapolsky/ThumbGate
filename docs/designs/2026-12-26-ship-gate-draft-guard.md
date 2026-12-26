# Ship gate draft and hold pre-merge guard

*   **Author:** Antigravity CTO Session
*   **Status:** Proposed
*   **Date:** 2026-12-26
*   **Brief:** [concepts_brief.md](reviews/2026-12-26-ship-gate-draft-guard/concepts_brief.md)

## Overview

When a pull request is converted to draft (or labelled `do-not-merge` / `igor-review`, closed, or updated with a new head commit) after `ship-gate` `policy` has already emitted `verdict=auto`, the in-progress `merge` job currently crashes when `gh pr merge` fails with `GraphQL: Pull Request is still a draft`. This design closes that race in two layers: cancelling in-flight runs on `converted_to_draft`, and re-checking live pull request merge eligibility in the `merge` job via a tested pure helper in `scripts/ship-policy.js` before calling `gh pr merge`.

## Problem

On PR #6957 (`claude/post-graphics-1224`), every test and security check passed, yet `ship-gate:merge` failed permanently on commit `5e30ae23d8cd16e9f1a101527949b1f81780e25e` (run `51821945640`, job `160211460155`):

1. At `2026-12-25T17:28:17Z`, removing `do-not-merge` started `ship-gate`. `policy` evaluated the non-draft PR as `verdict=auto` and applied `routine`.
2. At `2026-12-25T17:29:21Z`, while `test` was running, the PR was converted to draft (`convert_to_draft`).
3. `.github/workflows/ship-gate.yml` subscribes to `pull_request.types: [opened, synchronize, reopened, ready_for_review, labeled, unlabeled]` — `converted_to_draft` is missing. The in-progress run was therefore neither cancelled nor re-evaluated to `verdict=hold` (leaving the stale `routine` label intact).
4. At `2026-12-25T17:30:33Z`, the `merge` job ran its GraphQL query for `reviewThreads` (0 open threads), removed `needs-fix`, and executed `gh pr merge 6957 --squash --delete-branch --match-head-commit 5e30ae23...`, which exited 1 with `GraphQL: Pull Request is still a draft (mergePullRequest)`.

The same pre-merge race also exists if a PR is closed/merged externally, labelled `do-not-merge` or `igor-review` right as `merge` finishes waiting for checks (before Actions cancels the job), or receives a new commit during the wait loop.

## Goals

*   Converting a PR to draft cancels any in-flight `ship-gate` run via the existing per-PR concurrency group and re-runs `policy` so it transitions to `hold` and removes `routine`.
*   Before calling `gh pr merge`, the `merge` job re-checks live PR state (`state`, `isDraft`, `headRefOid`, `labels`, and unresolved `reviewThreads`) in a single GraphQL request.
*   Intentional holds (`isDraft`, non-`OPEN` state, `do-not-merge`, `igor-review`, or superseded head SHA) exit `0` with a clear `::warning::` annotation and do **not** add `needs-fix`.
*   Actionable review blockers (unresolved review threads, truncated thread pages) continue to exit `0` and add `needs-fix`.
*   Malformed or unreadable pre-merge GraphQL responses fail closed (never merge).

## Non-Goals

*   Adding any new GitHub Actions workflow.
*   Changing `config/ship-policy.json` labels, thresholds, or branch-protection rules.
*   Auto-converting draft PRs to ready or auto-merging draft PRs.

## Critical User Journeys (CUJs)

### CUJ 1: PR converted to draft while `ship-gate` is in flight

*   **Given**: A routine PR has `ship-gate` running in `test` or waiting in `merge`.
*   **When**: An author or coordinator converts the PR to draft.
*   **Then**: GitHub fires `pull_request` (`converted_to_draft`), cancelling the in-flight run under concurrency group `ship-gate-<PR_NUMBER>`. The new `policy` job computes `verdict=hold`, removes `routine`, and skips `test` and `merge`. Even if the `merge` step executes before cancellation takes effect, the pre-merge check sees `isDraft: true`, logs a warning, skips `gh pr merge`, does not add `needs-fix`, and exits `0`.

### CUJ 2: PR stays open, non-draft, unlabelled, matching head SHA, 0 open threads

*   **Given**: A routine PR with `verdict=auto`, green checks, 0 unresolved review threads, open non-draft state, no hold/owner-review labels, and `headRefOid === HEAD_SHA`.
*   **When**: The `merge` job runs `pre-merge-check`.
*   **Then**: `pre-merge-check` outputs `{ ok: true, action: 'merge' }`, removes `needs-fix` if present, and runs `gh pr merge --squash --delete-branch --match-head-commit "$HEAD_SHA"` unchanged.

### CUJ 3: Hold label, owner-review label, or unresolved review thread appears during check wait

*   **Given**: `policy` emitted `verdict=auto`, and while `merge` waited for checks, either `do-not-merge` / `igor-review` was added or an unresolved review thread was posted.
*   **When**: The `merge` job runs `pre-merge-check`.
*   **Then**: For `do-not-merge` or `igor-review`, `merge` logs a warning and exits `0` without adding `needs-fix` and without merging. For an unresolved review thread (or truncated thread list), `merge` logs a warning, adds `needs-fix`, and exits `0` without merging.

## Technical Plan (Architecture)

```text
pull_request (converted_to_draft)
   └─► concurrency: ship-gate-<PR> (cancel-in-progress: true)
          └─► policy (on main) ─► evaluatePr (isDraft=true) ─► verdict=hold, removes routine

merge job (on main, after checks == green)
   └─► single GraphQL query (state, isDraft, headRefOid, labels, reviewThreads + pageInfo)
          └─► node scripts/ship-policy.js pre-merge-check --head-sha "$HEAD_SHA" (stdin JSON)
                 ├─► action == "merge"     ─► remove needs-fix, gh pr merge --match-head-commit
                 ├─► action == "needs-fix" ─► ::warning::, add needs-fix, exit 0
                 ├─► action == "skip"      ─► ::warning::, exit 0 (no needs-fix, no merge)
                 └─► action == "error"     ─► ::error::, exit 1 (fail closed on malformed payload)
```

1. **Workflow trigger (`.github/workflows/ship-gate.yml`):**
   - Add `converted_to_draft` to `on.pull_request.types`.
   - `policy`'s existing `if:` condition already allows all non-`labeled`/non-`unlabeled` `pull_request` actions, so `converted_to_draft` runs `policy`, which hits `if (pr.isDraft) return { verdict: 'hold', ... }` in `scripts/ship-policy.js`, removes the `routine` label in `case "$VERDICT"`, and skips `test`/`flag`/`merge`.
   - Note on fork safety: the existing `concurrency` group adds `-fork-readonly` for non-control-label fork events; `converted_to_draft` on a same-repo PR shares the `ship-gate-<PR_NUMBER>` group and cancels in-flight runs immediately. For fork PRs, `converted_to_draft` is also added to the non-fork-readonly cancel condition so converting a fork PR to draft cancels any steward-dispatched run too, while `policy`'s fork write guard (`Post sticky review comment and labels`) remains unchanged.
2. **Pure pre-merge evaluator (`scripts/ship-policy.js`):**
   - Add `evaluatePreMerge(prData, { expectedHeadSha, policy = loadPolicy() } = {})` returning `{ ok, action, reason, openThreads }`:
     - Validate `prData` is an object with string `state` and boolean `isDraft`; if missing/malformed, return `{ ok: false, action: 'error', reason: 'Malformed pull request state payload.', openThreads: null }`.
     - If `prData.state !== 'OPEN'`, return `{ ok: false, action: 'skip', reason: 'PR state is <STATE> (not OPEN).', openThreads: 0 }`.
     - If `prData.isDraft === true`, return `{ ok: false, action: 'skip', reason: 'PR is a draft.', openThreads: 0 }`.
     - Read label names from `prData.labels` (accepting `{ nodes: [{ name }] }` or string/object arrays). Also check `labels.pageInfo && labels.pageInfo.hasNextPage === true` -> fail closed (`action: 'error'`, cannot verify absence of hold labels).
     - Read hold label (`policy.labels.hold`, default `'do-not-merge'`) and owner-review label (`policy.labels.ownerReview`, default `'igor-review'`). If either is present, return `{ ok: false, action: 'skip', reason: 'Labelled `<label>`.', openThreads: 0 }`.
     - If `expectedHeadSha` is non-empty and `prData.headRefOid` is present and `prData.headRefOid !== expectedHeadSha`, return `{ ok: false, action: 'skip', reason: 'Head commit moved (...).', openThreads: 0 }`.
     - Count unresolved review threads from `prData.reviewThreads` (accepting `{ nodes: [{ isResolved }], pageInfo: { hasNextPage } }` or array). If `hasNextPage === true` and `openThreads === 0`, fail closed with `{ ok: false, action: 'needs-fix', reason: 'More than 100 review threads; cannot verify all are resolved.', openThreads: null }`.
     - If `openThreads > 0`, return `{ ok: false, action: 'needs-fix', reason: '<N> review thread(s) open.', openThreads }`.
     - Otherwise return `{ ok: true, action: 'merge', reason: 'Ready to merge.', openThreads: 0 }`.
   - Add CLI subcommand `node scripts/ship-policy.js pre-merge-check [--head-sha <sha>] [--stdin]` (reads GraphQL JSON from stdin, accepts either raw `pullRequest` object or `{ data: { repository: { pullRequest } } }`, prints single-line JSON `{ ok, action, reason, openThreads }`, exits `0` always for valid decisions and exits `0` with `action: 'error'` on malformed payload so the workflow can inspect `.action` explicitly and exit `1` on `error`).
3. **Workflow merge step (`.github/workflows/ship-gate.yml`):**
   - Replace the existing `open_threads` GraphQL snippet in `merge` with a single GraphQL query selecting `state isDraft headRefOid labels(first:100){nodes{name} pageInfo{hasNextPage}} reviewThreads(first:100){nodes{isResolved} pageInfo{hasNextPage}}`.
   - Pipe its output to `node scripts/ship-policy.js pre-merge-check --stdin --head-sha "$HEAD_SHA"`.
   - Branch on `action`:
     - `merge`: remove `needs-fix`, run `gh pr merge "$PR_NUMBER" --squash --delete-branch --match-head-commit "$HEAD_SHA"`.
     - `needs-fix`: `echo "::warning::$reason Not merging."`, `gh pr edit "$PR_NUMBER" --add-label needs-fix || true`, `exit 0`.
     - `skip`: `echo "::warning::$reason Skipping merge."`, `exit 0` (do NOT add `needs-fix`).
     - anything else (`error` or empty): `echo "::error::Pre-merge check failed: $reason"`, `exit 1`.
4. **Tests (`tests/ship-policy.test.js`):**
   - Unit tests for `evaluatePreMerge` covering: open ready PR (`merge`), draft PR (`skip`), closed/merged PR (`skip`), `do-not-merge` label (`skip`), `igor-review` label (`skip`), moved `headRefOid` (`skip`), unresolved review threads (`needs-fix`), truncated review threads (`needs-fix`), truncated labels (`error`), malformed/null payload (`error`), GraphQL envelope unwrapping.
   - Workflow contract test asserting `.github/workflows/ship-gate.yml` includes `converted_to_draft` in `on.pull_request.types` and invokes `scripts/ship-policy.js pre-merge-check` in `merge` before `gh pr merge`.

## Alternatives Considered

### Alternative A: Check `isDraft` only in YAML bash/jq without `scripts/ship-policy.js`

*   **Pros**: Fewer lines changed; leaves `scripts/ship-policy.js` untouched.
*   **Cons**: Duplicates `do-not-merge` and `igor-review` label names out of `config/ship-policy.json`; bash/jq parsing logic cannot be unit-tested cleanly in Node's test runner and is easy to subtly break on `null` or paginated fields.
*   **Reason for Rejection**: Rejected by author — putting the decision logic in `scripts/ship-policy.js` keeps `config/ship-policy.json` as the single source of truth and makes every edge case directly unit-testable.

### Alternative B: Add only `converted_to_draft` trigger without a pre-merge guard

*   **Pros**: Minimal 1-line edit to `.github/workflows/ship-gate.yml`.
*   **Cons**: Leaves a timing window between webhook delivery/cancellation and `gh pr merge`, and does not protect against `workflow_dispatch` runs on draft PRs or label/head races during the check-wait loop.
*   **Reason for Rejection**: Rejected by author — defense in depth eliminates both the stale-run failure and the race window.

### Alternative C: Swallow all `gh pr merge` errors with `|| true`

*   **Pros**: Never turns `merge` red.
*   **Cons**: Hides real merge failures (auth expiry, branch protection regressions, merge conflicts, GitHub API outages).
*   **Reason for Rejection**: Rejected by author — violates fail-closed reliability; only verified intentional holds should skip cleanly.

## Accepted trade-offs

*   If a PR has more than 100 labels (`labels.pageInfo.hasNextPage === true`), `evaluatePreMerge` fails closed (`action: 'error'`) rather than paginating labels in bash; ThumbGate PRs never approach 100 labels, and failing closed is the safe direction.
*   `converted_to_draft` does not retroactively erase an older failed check run from a previous push, but it immediately triggers a fresh `policy` run on the same head SHA that removes `routine` and skips `merge`.

## Non-Functional Requirements

*   **Security & Privacy**: `.github/workflows/ship-gate.yml` continues checking out `ref: main` in both `policy` and `merge`, so a PR cannot alter `evaluatePreMerge` or `config/ship-policy.json`. No new permissions or tokens are required.
*   **Performance & Latency**: Zero additional GitHub API calls (reuses the single GraphQL call already in `merge`) and <5 ms local Node evaluation.
*   **Rollout & Rollback**: Standard PR merge to `main`. Rollback is a single `git revert` of the squash commit.

## Files

*   `.github/workflows/ship-gate.yml`
*   `scripts/ship-policy.js`
*   `tests/ship-policy.test.js`
*   `.changeset/ship-gate-draft-guard.md`
*   `docs/designs/2026-12-26-ship-gate-draft-guard.md`

## Detailed Implementation Plan

### Phase 1: Pure pre-merge helper and CLI command (`scripts/ship-policy.js`)

1. Add helper `unwrapPullRequest(raw)` that accepts either a GraphQL response `{ data: { repository: { pullRequest } } }` or a direct `pullRequest` object, returning the object or `null`.
2. Add `evaluatePreMerge(raw, options = {})` where `options` supports `{ expectedHeadSha = '', policy = loadPolicy() }`:
   - Call `pr = unwrapPullRequest(raw)`.
   - If `!pr || typeof pr !== 'object' || typeof pr.state !== 'string' || typeof pr.isDraft !== 'boolean'`, return `{ ok: false, action: 'error', reason: 'Malformed pull request state payload.', openThreads: null }`.
   - If `pr.state !== 'OPEN'`, return `{ ok: false, action: 'skip', reason: \`PR state is ${pr.state}, not OPEN.\`, openThreads: 0 }`.
   - If `pr.isDraft`, return `{ ok: false, action: 'skip', reason: 'PR is a draft.', openThreads: 0 }`.
   - Extract labels from `Array.isArray(pr.labels) ? pr.labels : (pr.labels && Array.isArray(pr.labels.nodes) ? pr.labels.nodes : null)`. If `labels === null` or `pr.labels && pr.labels.pageInfo && pr.labels.pageInfo.hasNextPage === true`, return `{ ok: false, action: 'error', reason: 'Could not read full label list.', openThreads: null }`.
   - Normalize label names into a `Set`. Check `holdLabel = (policy.labels && policy.labels.hold) || 'do-not-merge'` and `ownerLabel = (policy.labels && policy.labels.ownerReview) || 'igor-review'`. If either is in the set, return `{ ok: false, action: 'skip', reason: \`Labelled ${matched}.\`, openThreads: 0 }`.
   - If `options.expectedHeadSha && typeof pr.headRefOid === 'string' && pr.headRefOid && pr.headRefOid !== options.expectedHeadSha`, return `{ ok: false, action: 'skip', reason: \`Head commit moved from ${options.expectedHeadSha.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)}.\`, openThreads: 0 }`.
   - Extract `threads` from `Array.isArray(pr.reviewThreads) ? pr.reviewThreads : (pr.reviewThreads && Array.isArray(pr.reviewThreads.nodes) ? pr.reviewThreads.nodes : null)`. If `threads === null`, return `{ ok: false, action: 'error', reason: 'Could not read review threads.', openThreads: null }`.
   - Compute `openThreads = threads.filter((t) => t && t.isResolved === false).length`.
   - If `openThreads > 0`, return `{ ok: false, action: 'needs-fix', reason: \`${openThreads} review thread(s) open.\`, openThreads }`.
   - If `pr.reviewThreads && pr.reviewThreads.pageInfo && pr.reviewThreads.pageInfo.hasNextPage === true`, return `{ ok: false, action: 'needs-fix', reason: 'More than 100 review threads; cannot confirm all are resolved.', openThreads: null }`.
   - Return `{ ok: true, action: 'merge', reason: 'Ready to merge.', openThreads: 0 }`.
3. In `main()`, add `cmd === 'pre-merge-check'`:
   - Read JSON from `fs.readFileSync(0, 'utf8')` when `--stdin` is passed (or fetch via `gh api graphql` when `--pr <N>` is passed without `--stdin`).
   - Parse JSON in a `try/catch`; on parse failure, emit `{ ok: false, action: 'error', reason: 'Invalid JSON input.', openThreads: null }`.
   - Otherwise emit `JSON.stringify(evaluatePreMerge(parsed, { expectedHeadSha: args['head-sha'] || '', policy }))`.
   - Export `evaluatePreMerge` and `unwrapPullRequest` from `scripts/ship-policy.js`.

### Phase 2: Workflow update (`.github/workflows/ship-gate.yml`)

1. Line 16: change `types: [opened, synchronize, reopened, ready_for_review, labeled, unlabeled]` to `types: [opened, synchronize, reopened, ready_for_review, converted_to_draft, labeled, unlabeled]`.
2. Line 46-48 (fork concurrency group): include `github.event.action != 'converted_to_draft'` alongside the control-label exclusion so converting a fork PR to draft cancels a steward-dispatched run in the same `ship-gate-<PR_NUMBER>` group.
3. Lines 207-218 (`merge` job):
   - Query `state isDraft headRefOid labels(first:100){nodes{name} pageInfo{hasNextPage}} reviewThreads(first:100){nodes{isResolved} pageInfo{hasNextPage}}`.
   - Pipe the GraphQL output into `node scripts/ship-policy.js pre-merge-check --stdin --head-sha "$HEAD_SHA"`.
   - Parse `action` and `reason` with `node -e`, then `case "$action"` on `merge` / `skip` / `needs-fix` / `*` (fail closed with `exit 1`).

### Phase 3: Tests and changeset

1. Add unit and workflow contract tests to `tests/ship-policy.test.js`.
2. Add `.changeset/ship-gate-draft-guard.md` (`patch`).
3. Verify locally:
   - `node --test tests/ship-policy.test.js tests/design-review-gate.test.js tests/changeset-check.test.js`
   - `node scripts/design-review-gate.js check --base origin/main --head HEAD`
   - `node scripts/docs-drift-check.js`
