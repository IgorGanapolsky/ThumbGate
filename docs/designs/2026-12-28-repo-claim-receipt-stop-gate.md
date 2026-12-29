# Design Doc: Repo Claim-Receipt Verification & Stop-Hook Gate

## Problem
1. **Stop-hook architecture:** Before an assistant reply is delivered, `scripts/hook-stop-anti-claim.js` (protected from edits by `self-protect-hooks-disable` in ThumbGate's PreToolUse engine, which guards tool invocations before execution) runs synchronously on the reply text and same-turn tool calls. It delegates hard blocks (`decision: "block"`) to `scripts/universal-claim-evaluator.js` and non-blocking reminders ("Starter rules" 1–3, the baseline anti-overclaim coaching rules) to `scripts/starter-reply-rules.js`. Sibling `scripts/claim-gate-stop.js` checks generic present-tense state claims and is untouched.
2. **Broken ancestry check:** `scripts/autonomous-backlog-preflight.js` queried GitHub's full `compare/<sha>...<main>` endpoint without `?per_page=1` or `--jq`, overflowing Node's 1 MiB `execFileSync` buffer (`ENOBUFS`) once a merged PR fell >25 commits behind `main` and silently reporting `FALSE`.
3. **Unverified repo claims:** Assertions (`PR #N merged to main`, `CodeQL = 0`, `0 open PRs`, `zero backlog`, `LaunchAgents are loaded`, `durable macOS daily routines are running`) lacked Stop-hook verification against live evidence.

## Goals & Non-Goals
- **Goals:** (1) Fix `checkAncestorOfMain` / `ghJson` in `scripts/autonomous-backlog-preflight.js` and persist atomic `--claim-receipt` JSON (`~/.local/state/thumbgate-routines/last-claim-receipt.json`; override via `--write-receipt <path>` or `THUMBGATE_CLAIM_RECEIPT_PATH`, where `""` disables both reading and writing). (2) Wire `scripts/repo-claim-receipt-check.js` into `scripts/universal-claim-evaluator.js` (hard block) and `scripts/starter-reply-rules.js` (Starter rule 4). (3) Enforce strict repo scoping and `<= 120s` observation-start freshness.
- **Non-Goals:** Editing `scripts/hook-stop-anti-claim.js`, live GitHub calls inside the Stop hook, cryptographic receipt signing (HMAC), per-repo receipt filenames, or changing `scripts/claim-gate-stop.js`.

## Proposed Design
1. **Receipt producer (`scripts/autonomous-backlog-preflight.js --claim-receipt [--prs N,...] [--write-receipt <path>] [--no-write-receipt]`):**
   - `ghJson()` uses `maxBuffer: 16 MiB`, `timeoutMs: 15000`, fails fast on HTTP `401/403/404/422/429` (`Not Found`, `Unprocessable Entity`, `Too Many Requests`, `rate limit`), and retries transient errors up to 2 times (bounded inside `collectClaimReceipt` to `retries: 1`, `timeoutMs: 12000`, and a shared 45s collection deadline so runs never self-expire the 120s TTL).
   - `checkAncestorOfMain()` queries `compare/<sha>...<main>?per_page=1 --jq '{status,ahead_by,behind_by}'` (`ahead`/`identical` = true). On API error, it verifies local `git remote get-url origin` matches `repo` before falling back to `git merge-base --is-ancestor`.
   - `collectClaimReceipt()` captures ISO-8601 `checkedAt` at observation start, counts `nonContributorIssues` via existing `classifyIssue(i).bucket !== 'contributor_open'` (leaving `good first issue`/`help wanted` open), matches `launchctl list` lines by exact whitespace-delimited token for `com.thumbgate.autonomous-steward` and `com.thumbgate.daily-morning-pulse`, and checks today's local-day entry (ISO timestamp or `YYYY-MM-DD`) in `~/.local/state/thumbgate-routines/daily-pulse.jsonl` (`hasTodayPulse`).
   - Receipt JSON schema: `{ checkedAt, startedAt?, repo, mainSha, scoreboard: { openIssues, nonContributorIssues, openPrs, readyPrs, draftPrs, codeqlOpen, dependabotOpen, secretsOpen, advisoriesOpen }, claims: { scoreboardComplete, allRequestedPrsMergedToMain, mainCiTerminalGreen, codeqlZero, durableDailyRoutines }, prs: [{ number, state, merged, baseRef, mergeCommitSha, mergedToMain, reason }], routines: { requiredLabels, loadedLabels, missingLabels, hasTodayPulse } }`. `scoreboardComplete` requires all 8 core counts non-null (informational in ledger); `mainCiTerminalGreen` checks latest `ci.yml` run on `mainSha` is `completed`/`success`; `advisoriesOpen` is informational (not part of `zeroBacklog`). `writeClaimReceiptFile()` writes `<path>.<pid>.tmp` + `renameSync`, unlinking `.tmp` and warning on stderr on error.
2. **Stop-hook verifier (`scripts/repo-claim-receipt-check.js`):**
   - `parseRepoCompletionClaims()` strips quoted blocks and Markdown `| ... | FALSE |` rows, splits sentences on `.`, `\n`, `!`, `?`, excludes clause delimiters (`[,:;—–-|()]`) from preceding-negation bridges so `"No blockers — PR #42 merged to main"` is caught, ignores genuine interrogatives while catching `"Did CI pass? PR #42 merged to main — anything else?"`, and extracts `codeqlZero`, `zeroOpenPrs`, `zeroBacklog`, `durableRoutines`, `launchAgentsLoaded`, and `mergedToMainPrs`.
   - `readFreshClaimReceipt()` parses ISO-8601 `checkedAt` (and optional legacy `startedAt?` via `Math.min`), checks age `<= 120s`, requires non-empty `parsed.repo`, rejects the resolved default path when `expectedRepo` (`options.repo` or `git remote get-url origin`) is unresolved, and rejects repo mismatches.
   - `evaluateRepoClaimReceiptChecks()` (called by `universal-claim-evaluator.js` with `{ ...options, cwd: repoRoot }`) hard-blocks contradictions (or missing receipts when `THUMBGATE_REQUIRE_CLAIM_RECEIPT=1`): `codeqlZero` (`claims.codeqlZero`), `zeroOpenPrs` (`scoreboard.openPrs===0`), `zeroBacklog` (`openPrs===0 && nonContributorIssues===0 && codeqlOpen===0 && dependabotOpen===0 && secretsOpen===0 && mainCiTerminalGreen`; falls back from `nonContributorIssues` to `openIssues` only on `undefined`, never `null`), `launchAgentsLoaded` (`missingLabels.length===0 && loadedLabels.length>=requiredLabels.length`), `durableRoutines` (`claims.durableDailyRoutines`), and `mergedToMainPrs` (`prs.find(p => p.number===N).mergedToMain===true`).
   - **Starter rule 4** (`evaluateRepoClaimStarterReminder()`, called from `starter-reply-rules.js` defaulting `cwd` to `options.cwd || process.cwd()`): emits a reminder when a claim lacks both a confirming fresh receipt and a matching same-turn Bash call: persisted `--claim-receipt` (without `--no-write-receipt`) covers scoreboard/routine claims; `code-scanning/alerts` covers `codeqlZero`; `gh pr list` covers `zeroOpenPrs`; `launchctl list` covers `launchAgentsLoaded`/`durableRoutines`; `mergedToMainPrs` requires exact CSV `--prs <N>` on a persisted `--claim-receipt` call, `gh pr view <N>\b`, or `pulls/<N>\b`. `THUMBGATE_REPO_CLAIM_GATE=0` disables both hard blocks and Starter rule 4.

## Alternatives Considered
1. **Live GitHub calls inside the Stop hook:** Rejected — violates latency budgets and offline determinism.
2. **Editing `scripts/hook-stop-anti-claim.js` directly:** Rejected — blocked by `self-protect-hooks-disable`.
3. **Conflating `0 open PRs` with `zero backlog` or LaunchAgent load with daily pulse:** Rejected — creates false positives/negatives.

## Accepted Trade-offs
- **Local receipt trust boundary & single default file:** Relying on OS user-home permissions (`~/.local/state/thumbgate-routines/last-claim-receipt.json`) and PreToolUse env-override blocks rather than HMAC signing or per-repo filenames keeps the verifier dependency-free and matches existing `.thumbgate/` state files; atomic temp+rename prevents torn reads, strict `parsed.repo` matching blocks cross-repo reuse, and `THUMBGATE_CLAIM_RECEIPT_PATH` isolates concurrent runs when needed.
- **Default mode, `ci.yml` scope & heuristic limits:** Default mode hard-blocks contradicted receipts and reminds via Starter rule 4 when absent (`THUMBGATE_REQUIRE_CLAIM_RECEIPT=1` enforces strict missing-receipt blocking). `mainCiTerminalGreen` tracks `ci.yml` on `mainSha`; multi-workflow aggregation is deferred. Starter rule 4's same-turn Bash heuristic and `checkAncestorOfMain`'s local `git merge-base` fallback (which allows remote-less synthetic test repos while rejecting parseable mismatched GitHub remotes, relying on SHA immutability) are intentionally lightweight rather than full shell/API parsers. Static regex literals only (passes `pr-hygiene-guard`), stopping preceding-negation bridges at clause punctuation and conjunctions (`and`/`but`/`so`).

## Risks & Mitigations
- **Cross-repo leakage / missing `cwd`:** Mitigated by defaulting `cwd` to `process.cwd()` in `starter-reply-rules.js` and `repoRoot` in `universal-claim-evaluator.js`, requiring non-empty `parsed.repo`, and rejecting the resolved default path when repo slug is unknown.
- **Collection latency vs 120s TTL:** Mitigated by 45s collection budget, 12s per-call timeout, single retry, and fail-fast HTTP `401/403/404/422/429`.
- **Env overrides (`THUMBGATE_REPO_CLAIM_GATE=0`, `THUMBGATE_CLAIM_RECEIPT_PATH`):** Match existing Stop-hook operator switches (such as `THUMBGATE_DEPLOY_PROOF_GATE=0`); PreToolUse rules block agent sessions from exporting `THUMBGATE_*` overrides.

## Detailed Implementation Plan
- Update `scripts/autonomous-backlog-preflight.js`, add `scripts/repo-claim-receipt-check.js` (`package.json` `"files"`), wire `scripts/universal-claim-evaluator.js` and `scripts/starter-reply-rules.js`, and test all paths in `tests/autonomous-backlog-preflight.test.js` and `tests/repo-claim-receipt-check.test.js` (`package.json` `test:automation`).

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

<!-- design-review
verdict: GO
doc_sha256: d1d3ef645d8738864aa07a942bfcba00b4b2d3a06beb798149e14d555f83487e
author_run: d7588621-19dc-43cd-9376-c86998995bb5
stamped_at: 2026-12-29T05:05:12Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-28-repo-claim-receipt-stop-gate/comprehension.md
report_sha256 comprehension: 206bdd077dd769d5a24c19257a7077e43ae29be990a0f3223d1b420d3eb4cf87
review adversarial: docs/designs/reviews/2026-12-28-repo-claim-receipt-stop-gate/adversarial.md
report_sha256 adversarial: de0bcd187469a53ea4a19d9ef541a72a3595087f96ebcc08cc927406b61b6da6
review readiness: docs/designs/reviews/2026-12-28-repo-claim-receipt-stop-gate/readiness.md
report_sha256 readiness: e1a9f35c7773546f11e6ed703ccc58cd938265c383558b639b9f339a806ed078
-->
