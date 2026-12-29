# Design Doc: Repo Claim-Receipt Verification & Stop-Hook Gate

## Problem
1. **Stop-hook architecture:** Before an assistant reply is delivered, `scripts/hook-stop-anti-claim.js` (protected by ThumbGate's `self-protect-hooks-disable` rule) runs synchronously on the reply text and same-turn tool calls, delegating hard blocks (`decision: "block"`) to `scripts/universal-claim-evaluator.js` and non-blocking reminders (Starter rules 1–3) to `scripts/starter-reply-rules.js`. (A sibling gate, `scripts/claim-gate-stop.js`, checks generic present-tense state claims and is untouched here.)
2. **Broken ancestry check:** `scripts/autonomous-backlog-preflight.js` queried GitHub's full `compare/<sha>...<main>` endpoint without `?per_page=1` or `--jq`, overflowing Node's 1 MiB `execFileSync` buffer (`ENOBUFS`) once a merged PR fell >25 commits behind `main` and silently reporting it `FALSE`.
3. **Unverified repo claims:** Assertions like `PR #N merged to main`, `CodeQL = 0`, `0 open PRs`, `zero backlog`, `LaunchAgents are loaded`, and `durable macOS daily routines are running` had no Stop-hook verifier checking them against live evidence.

## Goals & Non-Goals
- **Goals:** (1) Fix `checkAncestorOfMain` / `ghJson` in `scripts/autonomous-backlog-preflight.js` and persist atomic `--claim-receipt` JSON (`~/.local/state/thumbgate-routines/last-claim-receipt.json`, override via `THUMBGATE_CLAIM_RECEIPT_PATH`, empty string disables). (2) Add `scripts/repo-claim-receipt-check.js` wired into `scripts/universal-claim-evaluator.js` (hard block) and `scripts/starter-reply-rules.js` (Starter rule 4 reminder). (3) Enforce strict repo scoping and `<= 120s` observation-start freshness.
- **Non-Goals:** Editing `scripts/hook-stop-anti-claim.js` (`self-protect-hooks-disable`), live GitHub calls inside the Stop hook, or modifying `scripts/claim-gate-stop.js`.

## Proposed Design
1. **Receipt producer (`scripts/autonomous-backlog-preflight.js --claim-receipt [--prs N,...] [--no-write-receipt]`):**
   - `ghJson()` uses `maxBuffer: 16 MiB`, `timeoutMs: 15000`, and up to 2 retries on non-HTTP/transient errors while failing fast on HTTP `401/403/404/422` (`Not Found` / `Unprocessable Entity`).
   - `checkAncestorOfMain()` queries `repos/<repo>/compare/<sha>...<main>?per_page=1 --jq '{status,ahead_by,behind_by}'` (~55 B); `status === 'ahead' || status === 'identical'` proves ancestry. On API error, it checks local `git remote get-url origin` matches `repo` before falling back to `git merge-base --is-ancestor`.
   - `collectClaimReceipt()` captures `checkedAt` at observation start (before API calls), counts `nonContributorIssues` via `classifyIssue(i).bucket !== 'contributor_open'` (leaving `good first issue` / `help wanted` contributor tickets open per repo policy), inspects macOS `launchctl list` for required labels (`com.thumbgate.autonomous-steward`, `com.thumbgate.daily-morning-pulse`), and checks today's local-day entry in `daily-pulse.jsonl` (`hasTodayPulse`).
   - Receipt JSON schema: `{ checkedAt, startedAt?, repo, mainSha, scoreboard: { openIssues, nonContributorIssues, openPrs, readyPrs, draftPrs, codeqlOpen, dependabotOpen, secretsOpen, advisoriesOpen }, claims: { scoreboardComplete, allRequestedPrsMergedToMain, mainCiTerminalGreen, codeqlZero, durableDailyRoutines }, prs: [{ number, state, merged, baseRef, mergeCommitSha, mergedToMain, reason }], routines: { requiredLabels, loadedLabels, missingLabels, hasTodayPulse } }`. `writeClaimReceiptFile()` writes atomically (`<path>.<pid>.tmp` + `renameSync`) and warns on stderr on failure.
2. **Stop-hook verifier (`scripts/repo-claim-receipt-check.js`):**
   - `parseRepoCompletionClaims()` strips quoted blocks and Markdown `| ... | FALSE |` ledger rows, ignores preceding negations, hypotheticals, trailing denials (`: FALSE`, `is not verified`, `still open`), and genuine questions (interrogative sentence starts or trailing `?` directly on the claim, while still catching `"PR #42 merged to main — anything else?"`), extracting: `codeqlZero`, `zeroOpenPrs`, `zeroBacklog`, `durableRoutines`, `launchAgentsLoaded`, and `mergedToMainPrs`.
   - `readFreshClaimReceipt()` validates `Math.min(startedAt ?? checkedAt, checkedAt)` age `<= 120s`, rejects the global default path when the caller's repo (`options.repo` or `git remote get-url origin`) is unresolved, and rejects receipts whose `repo` is missing or mismatches the current repo.
   - `evaluateRepoClaimReceiptChecks()` (called by `universal-claim-evaluator.js` with `{ ...options, cwd: repoRoot }`) hard-blocks whenever a fresh receipt contradicts any asserted claim (or when no fresh receipt exists and `THUMBGATE_REQUIRE_CLAIM_RECEIPT=1`):
     - `codeqlZero`: `claims.codeqlZero === true`. `zeroOpenPrs`: `scoreboard.openPrs === 0`.
     - `zeroBacklog`: `openPrs===0 && nonContributorIssues===0 && codeqlOpen===0 && dependabotOpen===0 && secretsOpen===0 && claims.mainCiTerminalGreen===true`.
     - `launchAgentsLoaded`: `routines.missingLabels.length === 0 && routines.loadedLabels.length >= requiredLabels.length` (independent of `hasTodayPulse`). `durableRoutines`: `claims.durableDailyRoutines === true` (loaded + `hasTodayPulse`).
     - `mergedToMainPrs`: finds `prs.find(p => p.number === N)`; contradicts if `mergedToMain !== true` (or if missing in strict mode).
   - **Starter rule 4** (`evaluateRepoClaimStarterReminder()`, forwarded options from `starter-reply-rules.js`): emits a non-blocking reminder if an asserted repo claim lacks both a confirming fresh receipt and a matching same-turn Bash command (`--claim-receipt` without `--no-write-receipt`, `code-scanning/alerts`, `gh pr list`, `launchctl list`, or word-bounded `--prs <N>` / `gh pr view <N>` / `pulls/<N>` for each claimed PR).

## Alternatives Considered
1. **Live GitHub calls inside the Stop hook:** Rejected — exceeds hook latency budgets and breaks offline determinism.
2. **Direct edits to `scripts/hook-stop-anti-claim.js`:** Rejected — blocked by `self-protect-hooks-disable`; delegating via `universal-claim-evaluator.js` and `starter-reply-rules.js` uses supported seams.
3. **Conflating `0 open PRs` with `zero backlog` or LaunchAgent load with daily pulse:** Rejected — causes false positives/negatives.

## Accepted Trade-offs
- Default mode hard-blocks contradicted fresh receipts and reminds via Starter rule 4 when absent; strict fail-closed on missing receipts is opt-in (`THUMBGATE_REQUIRE_CLAIM_RECEIPT=1`).
- Static regex literals only (zero dynamic `new RegExp`) to keep ReDoS risk zero and pass `pr-hygiene-guard` (CI's static security-smell gate).

## Risks & Mitigations
- **Shared global receipt across concurrent sessions/repos:** Mitigated by atomic temp+rename writes, strict `receipt.repo === currentRepo` matching, refusing the default path when the repo is unknown, and supporting per-session `THUMBGATE_CLAIM_RECEIPT_PATH`.
- **Env override / local file trust boundary:** `THUMBGATE_REPO_CLAIM_GATE=0` and `THUMBGATE_CLAIM_RECEIPT_PATH` follow existing Stop-hook env conventions (`THUMBGATE_DEPLOY_PROOF_GATE=0`) for operator testing; production agents are separately barred by PreToolUse gates from setting `THUMBGATE_*` overrides.
- **Slow API retries approaching 120s TTL:** Observation-start `checkedAt` ensures stale data is never mislabeled fresh; bounded 15s per-call timeouts and fail-fast HTTP 401/403/404/422 avoid multi-minute hangs.

## Detailed Implementation Plan
- Update `scripts/autonomous-backlog-preflight.js`, add `scripts/repo-claim-receipt-check.js` (registered in `package.json` `"files"`), wire `scripts/universal-claim-evaluator.js` and `scripts/starter-reply-rules.js`, and cover all cases in `tests/autonomous-backlog-preflight.test.js` and `tests/repo-claim-receipt-check.test.js` (`package.json` `test:automation`).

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
