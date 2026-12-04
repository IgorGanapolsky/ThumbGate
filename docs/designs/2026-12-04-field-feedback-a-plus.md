# Field feedback, 4 Dec 2026: fast, quiet, action-based gates

Status: implemented on branch `claude/project-thread-m92h19`. Fixtures: `tests/field-feedback-2026-12-04.test.js`.

## Problem

A team running ThumbGate in Claude Code and Cursor graded it 35 to 40 out of 100. Their report, with measurements:

1. **Hangs.** Cursor's `beforeMCPExecution` hook was `failClosed: true` and ran the full engine with no time budget, so a slow check stalled chat sends. The shell gate waited up to 6 s before its fallback. Claude Code's PreToolUse hook had no budget at all (Claude Code's default timeout is 60 s).
2. **Cost on every call.** Each tool call, including `Read`, paid for the full engine (about 430 modules) plus a lesson lookup: about 0.37 s per call on their machines.
3. **Refusing the fix.** One thumbs-down made a `hardDeny` gate that refused the thumbed-down call. The next call the person asked for (a reworded chat comment, a resend to STAGE, a `python3 -c` payload build) looked the same and was refused too.
4. **Claims judged on words.** The deploy-proof gate fired on "shipped sample" in a reply that said nothing was deployed. The anti-claim hook matched `\bdeployed\b` inside "nothing had been deployed". Neither looked at what the turn actually ran.
5. **Wrong lessons.** Per-call lesson lookup passed no project, so lessons from unrelated projects appeared. Lessons that kept failing were never retired automatically.
6. **Nagging.** A rule learned from a thumbs-down on a claim had the Stop hook ask the agent to report snapshot counts to the person 23 times.
7. **No record.** There was no single place that said what was blocked and why.
8. **Old Cursor extension.** Cursor's gallery served 1.47.2 while Open VSX had 1.79.2. Open VSX's 1.79.2 declares `engines.vscode: ^1.105.0`, newer than the VS Code base Cursor reports, so Cursor filters it out.

The hard blocks (self-protect, secret exfiltration, force-push and the rest of `DEFAULT_HARD_BLOCK_GATE_IDS`) were not part of the complaint and must keep blocking.

## Plan

Six changes, each small and testable on its own.

1. **Read-only fast path** (`scripts/read-only-fast-path.js`, called first in `bin/cli.js gate-check` and in `scripts/hook-pre-tool-use.js`). `Read`, `Grep`, `Glob`, `LS` and similar tools, and shell commands made only of read verbs (`ls`, `cat`, `grep`, `git log`, `git status`, `sed -n 'Np'` and so on) with no redirection, substitution, `xargs`, `tee`, `-exec` or `-delete`, return `{}` before the engine loads. Two checks still run on the fast path: the secret scanner on the input (`secret-scanner.scanHookInput`, so a read of `.env` or `~/.ssh/id_rsa` takes the full path) and the canary gate. `THUMBGATE_HOOK_FAST_PATH=0` turns it off.
2. **Time budget with a hard-block floor.** `gate-check-core.evaluateGateCheckBudgeted` races the full check against `THUMBGATE_HOOK_BUDGET_MS` (default 1500 ms). On timeout, `gates-engine.evaluateBlockingFloor` decides alone: a default hard block still denies; anything else is allowed with a one-line note and a `TIMEOUT` line in the block log. Cursor: `beforeMCPExecution` loses `failClosed` (new installs, `init` upgrades, and `cursor-self-heal`), and `runCursorMcpGate` gets the same race and floor (`THUMBGATE_CURSOR_MCP_BUDGET_MS`, default 2500 ms). The shell gate's budget drops from 6000 to 2500 ms; its floor child and `failClosed` stay.
3. **No lesson lookup on PreToolUse.** `gate-check-core` passes `skipLessons` to `runAsync` unless `THUMBGATE_HOOK_LESSONS=1`, and `hook-pre-tool-use.js` does the same. Lessons go in once per prompt through `prompt-lessons.js` (UserPromptSubmit), which is already project-scoped and capped at 3. When per-call lessons are turned back on, `runAsync` now passes the call's `cwd` so retrieval is project-scoped.
4. **Thumbs-down is a note by default.** `gates-engine.earnedHardBlock` counts `HARD_DENY_GATE_KEYS` only when `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. The gate is still written, regression-tested and shown as a warning. Learned claim rules in `claim-gate-stop.js` are logged, not enforced, unless `THUMBGATE_LEARNED_CLAIM_RULES=block`. Decision record: `docs/decisions/2026-12-01-one-thumb-blocks.md`, section 6.
5. **Claims judged on actions.** `deploy-proof-gate.evaluateDeployProof(text, { calls })` fires only when this turn ran a deploy action (`git push`, `gh pr merge`, `aws ecs update-service`, `kubectl apply`, `npm publish`, a deploy-named MCP tool and so on) and no health or status read (`curl`, `gh run view`, `aws ... describe`, `kubectl rollout status`, `/health`) followed it, and the reply claims a deploy. After a real deploy, "deployed to STAGE" counts as a claim. `hook-stop-anti-claim.js` reads the whole turn (`claim-gate-stop.collectTurns`), drops quoted text and negated or hypothetical matches, removes the bare `deployed` and `live` word patterns, and fires the completion reminder only when the turn ran no command or check.
6. **One log line per block** (`scripts/block-log.js`). `~/.thumbgate/blocks.log` (or `THUMBGATE_BLOCK_LOG`; `0` turns it off) gets `ISO DECISION gate host tool "what" | why: reason`, redacted with `secret-scanner.redactText`, rolled over at 1 MB. Written by `gate-check`, the plugin PreToolUse hook, the Cursor shell and MCP gates, and the Stop hooks. `thumbgate blocks --log` prints it.

Also: `lesson-effect.ineffectiveLessons` retires a lesson the same mistake followed 3 or more times (`minRepeats`), and `lesson-consolidate.scheduleAuto` runs consolidation in the background at most once a day from UserPromptSubmit (off under a test runner, in CI, or with `THUMBGATE_AUTO_CONSOLIDATE=0`). The VS Code extension's `engines.vscode` goes to `^1.96.0`; its only newer API use (`vscode.lm.registerMcpServerDefinitionProvider`) is already guarded.

## Alternatives

- **Cache verdicts per (tool, input) per session.** Rejected for non-read tools: the engine records state on every call (holds, the last allowed shell command that a later thumbs-down names, staged-secret scans on commit), so a cached allow would skip those writes. The fast path gets the same win for reads without that risk.
- **A long-lived daemon** for the warm engine (about 10 ms per call in `scripts/hook-latency-bench.js`). Larger change with its own failure modes (stale code after an update, socket permissions); left for a later design.
- **Keep thumbs-down refusals, but scope them tighter** (exact input match only). The field report's refused calls were near-identical to the thumbed-down ones, so tighter matching would still refuse them. Making it opt-in is the honest default.
- **Raise Cursor's timeout instead of budgeting.** It hides the stall rather than removing it.

## Files

- `bin/cli.js`
- `scripts/read-only-fast-path.js` (new)
- `scripts/block-log.js` (new)
- `scripts/gate-check-core.js`
- `scripts/gates-engine.js`
- `scripts/hook-pre-tool-use.js`
- `scripts/hook-stop-anti-claim.js`
- `scripts/deploy-proof-gate.js`
- `scripts/claim-gate-stop.js`
- `scripts/cursor-shell-gate.js`
- `scripts/cursor-self-heal.js`
- `scripts/auto-wire-hooks.js`
- `scripts/runtime-delegate.js`
- `scripts/block-report.js`
- `scripts/lesson-effect.js`
- `scripts/lesson-consolidate.js`
- `plugins/vscode-extension/package.json`
- `docs/decisions/2026-12-01-one-thumb-blocks.md`
- Tests: `tests/field-feedback-2026-12-04.test.js` (new), `tests/deploy-proof-gate.test.js`, `tests/hook-stop-anti-claim.test.js`, `tests/claim-gate-rules.test.js`, `tests/thumbs-down-enforcement.test.js`, `tests/thumbs-down-loop-e2e.test.js`, `tests/hard-deny-tenant-scope.test.js`, `tests/cursor-gate-budget.test.js`

## Detailed Implementation Plan

1. `read-only-fast-path.js`: `READ_ONLY_TOOLS`, `SHELL_TOOLS`, `isReadOnlyShellCommand` (split on `&&`, `||`, `;`, `|`; every segment's first word in `READ_VERBS` or an allowed `git` read; reject `UNSAFE_SHELL`), `decideReadOnly(input, env)` returning `'{}'` or `null`, and `tryFastPath()` which reads stdin once and caches it for the slow path (`stdinText`, `hasConsumedStdin`).
2. `bin/cli.js`: before the command switch, for `gate-check` call `tryFastPath()` and exit 0 with its output when non-null. Pass the cached stdin to `runtime-delegate.delegateIfNewer({ input })` (which pipes it to the newer runtime) and to `gateCheck()`. `gateCheck()` calls `evaluateGateCheckBudgeted` and `block-log.logHookVerdict`.
3. `gate-check-core.js`: `skipLessons`, `DEFAULT_HOOK_BUDGET_MS`, `hookBudgetMs`, `timeoutVerdict`, `evaluateGateCheckBudgeted`.
4. `gates-engine.js`: `thumbsDownBlocks(env)`; `earnedHardBlock` adds `HARD_DENY_GATE_KEYS` only when it is true; `runAsyncCore` passes `cwd` to lesson retrieval and skips it when `skipLessons`.
5. `hook-pre-tool-use.js`: fast path first, lessons only with `THUMBGATE_HOOK_LESSONS=1`, a block-log line in `block()`.
6. `deploy-proof-gate.js`: `DEPLOY_ACTION_RE`, `DEPLOY_TOOL_RE`, `HEALTH_READ_RE`, `HEALTH_TOOL_RE`, `isDeployAction`, `isHealthRead`, `deployActionState`; `evaluateDeployProof` returns null unless a deploy ran with no read after it.
7. `hook-stop-anti-claim.js`: `readCurrentTurn`, `firstAssertedMatch`, `NON_CHECK_TOOLS`, `logClaimDecision`; pass the turn's calls to `evaluateDeployProof`.
8. `claim-gate-stop.js`: learned rules go to `noted` unless `THUMBGATE_LEARNED_CLAIM_RULES=block`; `main` logs noted rules and nudges to the block log.
9. Cursor: `auto-wire-hooks.CURSOR_LOOP_HOOKS` drops `failClosed` from `beforeMCPExecution` and upgrades old entries; `cursor-self-heal` does the same; `cursor-shell-gate.runCursorMcpGate` races `runAsync` against `mcpBudgetMs`, falls back to `evaluateBlockingFloor`, logs denies and timeouts; `DEFAULT_BUDGET_MS` 2500; `bin/cli.js cursor-gate` logs denies.
10. Lessons: `minRepeats` in `ineffectiveLessons`; `scheduleAuto` called from `hook-auto-capture` after prompt lessons.
11. Tests listed under Files; run them plus the hook, Cursor, claim and lesson suites.
12. Measure: median of 20 runs per tool of `node bin/cli.js gate-check` in the `gate-verdict-diff` sandbox, on `origin/main` and on this branch.

## Accepted trade-offs

- Non-read calls still cost about 130 ms in a clean sandbox (Node start plus module load), above the 50 ms target. The field's 370 ms included per-call lesson lookup, which is now gone; a daemon (see Alternatives) is the route to the last 100 ms.
- A thumbs-down no longer refuses the call by default. A person who wants the old behavior sets `THUMBGATE_THUMBS_DOWN_BLOCKS=1`.
- On a budget timeout, non-hard-block gates (holds, learned warnings) are skipped for that one call. Hard blocks are not.
- The fast path trusts a fixed verb list. A read verb with an unexpected write flag is the risk; `UNSAFE_SHELL` covers the known ones (`-delete`, `-exec`, `--output`, `-o`, redirection), and anything unrecognized takes the full path.
