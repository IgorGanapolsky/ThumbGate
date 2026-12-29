# Design Doc: Repo Claim-Receipt Verification & Stop-Hook Gate

## Problem
1. `scripts/autonomous-backlog-preflight.js` checked PR-to-`main` ancestry via `gh api repos/<repo>/compare/<sha>...<main>` without `?per_page=1` or `--jq`. Once a merged PR fell >25 commits behind `main`, the response exceeded Node's default 1 MiB `execFileSync` `maxBuffer` (`ENOBUFS`), silently reporting merged PRs as `FALSE`.
2. Repo completion assertions (`PR #N merged to main`, `CodeQL = 0`, `0 open PRs`, `zero backlog`, `LaunchAgents are loaded`, `durable macOS daily routines are running`) were verified only by prose discipline rather than a Stop-hook check against a fresh live `--claim-receipt`.

## Goals & Non-Goals
- **Goals:** (1) Eliminate `ENOBUFS` and transient `gh` lookup flakiness in `checkAncestorOfMain` / `ghJson` and persist receipts atomically (`last-claim-receipt.json`) with observation-start `checkedAt` and `nonContributorIssues`. (2) Wire `scripts/repo-claim-receipt-check.js` into `scripts/universal-claim-evaluator.js` (hard-blocking Stop-hook path) and `scripts/starter-reply-rules.js` (Starter rule 4 reminder) without modifying `scripts/hook-stop-anti-claim.js`. (3) Scope receipts strictly to the current GitHub repo slug and `<= 120s` observation age.
- **Non-Goals:** Editing `scripts/hook-stop-anti-claim.js` (`self-protect-hooks-disable`), making Stop hooks perform live network calls, or editing `scripts/claim-gate-stop.js`.

## Proposed Design
1. **Compact ancestry & atomic receipt (`scripts/autonomous-backlog-preflight.js`):**
   - `ghJson()` uses `maxBuffer: 16 MiB` and retries transient network errors (max 2 retries, fail-fast on HTTP 404/422).
   - `checkAncestorOfMain()` queries `compare/<sha>...<main>?per_page=1 --jq '{status,ahead_by,behind_by}'` (~53 B) and falls back to local `git merge-base --is-ancestor` on API error.
   - `collectClaimReceipt()` captures `checkedAt` at observation start (before API fetches), counts `nonContributorIssues` via `classifyIssue(i) !== 'contributor_open'`, and persists JSON atomically (`tmp` + `renameSync`) via `writeClaimReceiptFile()` unless `--no-write-receipt`.
2. **Stop-hook verifier (`scripts/repo-claim-receipt-check.js`):**
   - `parseRepoCompletionClaims()` strips quoted blocks and Markdown `FALSE` rows, ignores negated/hypothetical/question/trailing-denial clauses, and extracts separate categories: `codeqlZero`, `zeroOpenPrs`, `zeroBacklog`, `durableRoutines`, `launchAgentsLoaded`, and `mergedToMainPrs`.
   - `readFreshClaimReceipt()` validates `Math.min(startedAt, checkedAt)` age `<= 120s` and matches `receipt.repo` against `options.repo` or `git remote get-url origin`.
   - `evaluateRepoClaimReceiptChecks()` hard-blocks via `scripts/universal-claim-evaluator.js` whenever a fresh receipt contradicts an asserted claim (and fails closed on missing receipt when `THUMBGATE_REQUIRE_CLAIM_RECEIPT=1`). Zero-backlog checks `openPrs===0 && nonContributorIssues===0 && codeql===0 && dependabot===0 && secrets===0 && mainCiTerminalGreen`. LaunchAgent load claims check `missingLabels.length === 0` independently of today's pulse; durable-routine claims require both loaded LaunchAgents and today's pulse.
   - `evaluateRepoClaimStarterReminder()` surfaces Starter rule 4 via `scripts/starter-reply-rules.js` when repo claims lack a confirming receipt or matching same-turn Bash command.

## Alternatives Considered
1. **Live GitHub API calls inside the Stop hook:** Rejected — adds network latency/flakiness inside hook timeout and violates offline determinism.
2. **Editing `scripts/hook-stop-anti-claim.js` directly:** Rejected — blocked by `self-protect-hooks-disable`; delegating through `universal-claim-evaluator.js` and `starter-reply-rules.js` uses the existing supported extension points.
3. **Treating `0 open PRs` as full zero-backlog:** Rejected — hides open non-contributor issues, security alerts, and red `main` CI.

## Accepted Trade-offs
- Default mode hard-blocks contradictions when a fresh receipt exists and emits Starter rule 4 when absent; strict fail-closed on absent receipts is opt-in (`THUMBGATE_REQUIRE_CLAIM_RECEIPT=1`) so normal non-release turns without receipts are not disrupted.
- Static regexes only (no dynamic `new RegExp`) to keep ReDoS risk zero and pass `pr-hygiene-guard`.

## Detailed Implementation Plan
- Update `scripts/autonomous-backlog-preflight.js` with compact compare query, `git merge-base` fallback, transient retries, observation-start `checkedAt`, `nonContributorIssues`, and atomic `writeClaimReceiptFile()`.
- Add `scripts/repo-claim-receipt-check.js` and register it in `package.json` `"files"`.
- Wire `evaluateRepoClaimReceiptChecks()` into `scripts/universal-claim-evaluator.js` and `evaluateRepoClaimStarterReminder()` into `scripts/starter-reply-rules.js`.
- Add unit and Stop-hook E2E tests in `tests/autonomous-backlog-preflight.test.js` and `tests/repo-claim-receipt-check.test.js` (registered in `package.json` `test:automation`).

## Files
- `scripts/autonomous-backlog-preflight.js`
- `scripts/repo-claim-receipt-check.js`
- `scripts/universal-claim-evaluator.js`
- `scripts/starter-reply-rules.js`
- `tests/autonomous-backlog-preflight.test.js`
- `tests/repo-claim-receipt-check.test.js`
- `package.json`
- `.changeset/truth-receipt-and-stop-gate.md`
- `docs/designs/2026-12-28-repo-claim-receipt-stop-gate.md`
- `docs/designs/reviews/2026-12-28-repo-claim-receipt-stop-gate/concepts_brief.md`
- `docs/designs/reviews/2026-12-28-repo-claim-receipt-stop-gate/comprehension.md`
- `docs/designs/reviews/2026-12-28-repo-claim-receipt-stop-gate/adversarial.md`
- `docs/designs/reviews/2026-12-28-repo-claim-receipt-stop-gate/readiness.md`
