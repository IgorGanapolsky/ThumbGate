# Field feedback, 4 Dec 2026: fast, quiet, action-based gates

Status: implemented on branch `claude/project-thread-m92h19`. Fixtures: `tests/field-feedback-2026-12-04.test.js`.

## Glossary

- **Gate**: one rule the engine checks before a tool call runs. A gate either *denies* (refuses the call) or *warns* (the call runs and the agent sees a note).
- **Default hard blocks** (`DEFAULT_HARD_BLOCK_GATE_IDS` in `scripts/gates-engine.js`): the built-in gates that deny for everyone with no setup: self-protect (editing or disabling the agent's hook settings, `~/.claude/settings.json`, ThumbGate's own files), secret exfiltration and detection, force-push, `rm -rf` on home or root, `git reset --hard`, `DROP TABLE`, cloud and cluster wipes. These are not part of this change and must keep denying.
- **Blocking floor** (`evaluateBlockingFloor`): a cheaper check that evaluates only the default hard blocks and other always-blocking declarative gates, skipping lessons and learned rules. It is the fallback when the full check cannot answer in time.
- **Learned gate**: a gate the engine writes from a person's thumbs-down. A **`hardDeny` gate** is a learned gate written from one thumbs-down on a specific command. `HARD_DENY_GATE_KEYS` is the set of those gates' ids. **Earned hard block** (`earnedHardBlock`) is the engine's test for "this learned gate denies rather than warns". Before this change it returned true for every `hardDeny` gate; a learned gate never becomes a default hard block.
- **Lesson**: a short note stored from a thumbs-down or thumbs-up ("check health after a deploy"). Lessons are shown to the agent as context; they never deny on their own, except under the opt-in `THUMBGATE_STRICT_KNOWLEDGE_CONFLICT=1`, where conflicting lessons deny an edit or destructive command (gate-check then keeps per-call lesson retrieval on, so that deny still runs). **Retiring** a lesson marks it inactive in the lesson store, so it is no longer shown (it is kept for history, not deleted).
- **Hold**: a temporary pause on chat sends after a thumbs-down, until the person replies. Holds already only warn by default; this change does not touch them.
- **Canary gate**: a check for planted decoy values (canary tokens); if one appears in a call, the full check runs.
- **Deploy-proof gate** and **anti-claim hook**: Stop hooks that read the agent's final reply. Deploy-proof sends a reply back once when it claims a deploy without proof. Anti-claim adds a one-line reminder when a reply says "done" or "fixed" with nothing to back it. **Learned claim rules** are claim patterns written from a thumbs-down on a reply.
- **`failClosed`**: a Cursor hook setting. Without it, Cursor lets the call through when the hook crashes or passes Cursor's 10 s limit; with it, Cursor refuses the call in those cases. It does not make Cursor wait longer: the stall came from the check itself taking seconds on every send.
- **Block log**: one line per decision in `~/.thumbgate/blocks.log` (new, section 6 of the plan).

## Problem

A team running ThumbGate in Claude Code and Cursor graded it 35 to 40 out of 100. Their report, with measurements:

1. **Hangs.** Cursor's `beforeMCPExecution` hook ran the full engine with no time budget, so every chat send waited seconds for the check. The shell gate waited up to 6 s before its fallback. Claude Code's PreToolUse hook had no budget at all.
2. **Cost on every call.** Each tool call, including `Read`, paid for the full engine (about 430 modules) plus a lesson lookup: about 0.37 s per call on their machines. Target: under 50 ms median, near zero on reads.
3. **Refusing the fix.** One thumbs-down made a `hardDeny` gate that refused the thumbed-down call. The next call the person asked for (a reworded chat comment, a resend to the staging environment, a `python3 -c` payload build) looked the same and was refused too.
4. **Claims judged on words.** The deploy-proof gate fired on "shipped sample" in a reply that said nothing was deployed. The anti-claim hook matched `\bdeployed\b` inside "nothing had been deployed". Neither looked at what the turn actually ran.
5. **Wrong lessons.** Per-call lesson lookup passed no project, so lessons from unrelated projects appeared. Lessons that kept failing were never retired automatically.
6. **Nagging.** A learned claim rule had the Stop hook push the agent to report tooling counts to the person 23 times.
7. **No record.** There was no single place that said what was blocked and why.
8. **Old Cursor extension.** Cursor's gallery served 1.47.2 while Open VSX (the registry Cursor's gallery reads from) had 1.79.2. Our extension declares `engines.vscode: ^1.105.0`. Cursor reports an older VS Code base, so it filters out every version that needs 1.105. Cursor staff on forum.cursor.com threads 176693 and 169510 give the publisher-side fix: lower `engines.vscode` (they suggest `^1.96` or lower) and republish.

## Non-goals

- Changing which gates are default hard blocks.
- A long-lived daemon to remove Node start-up cost (see Alternatives).
- Changing holds, or blocks that lesson-to-check enables after repeated thumbs-downs (3 or more); those still deny.

## Plan

Six changes, each small and testable on its own.

1. **Read-only fast path** (`scripts/read-only-fast-path.js`, called first in `bin/cli.js gate-check` and in `scripts/hook-pre-tool-use.js`). The input is normalized first with `harness-tool-names.canonicalizeToolCall` (`cmd` becomes `command`, `target_file` becomes `file_path`), the same as the full check. Then `Read`, `Grep`, `Glob`, `LS` and similar tools, and shell commands made only of read verbs, return `{}` before the engine loads.
   - The command may contain only letters, digits, spaces and `_ . / * , + % ~ & | ; -`, no word may start with `*`, and no option word may hold one (a wildcard can expand to a file named like an option, so `*` or `-del*` can become `-delete`). No quotes, `:`, `@`, `=`, `#`, `$` or brackets, so no URL, connection string, assignment, quoted message or inline secret can ride along. Several hard blocks (secret detection, outbound sends, self-protect-kill) match anywhere in a command's text, even inside a read; anything that could carry such text takes the full check, where those blocks decide exactly as they do today.
   - Read verbs, the whole list: `ls`, `cat`, `head`, `tail`, `wc`, `pwd`, `stat`, `du`, `df`, `which`, `grep`, `egrep`, `fgrep`, `rg`, `nl`, `cut`, `basename`, `dirname`, `realpath`, `whoami`, `find`, `cd` (not `echo`, which carries arbitrary text, not `tree`, whose `-H` writes files, and not `date`, whose `-s` sets the clock as root), and `git log/status/rev-parse/ls-files/describe/shortlog` with only listed options (`--oneline`, `-n`, `-5`, `--graph`, `--all`, `--short`, `--porcelain`, `--name-only` and similar). Any other git option takes the full check, because patch output (`-p`, `-U3`, `--cc`, `-c`, `--color-words` and more) can run textconv or an external diff program from repository config; `git blame` is left out for the same reason. Not on the list: verbs that can write a file named as an argument (`sort -o`, `uniq IN OUT`, `file -C`), `sed` (GNU sed takes `-i` anywhere and its `e` and `w` commands run programs or write files), and `git diff` / `git show`.
   - Quotes are outside the character set, so a quoted option (`'-delete'`) never gets this far. The whole command takes the full check if it has any of: redirection (`>`), substitution (`` ` ``, `$`, `<(`), a backslash, grouping (`(`, `)`, `{`, `}`), `!`, a lone `&` (background), `xargs`, `sudo`, `eval`, `exec`, `env`, `tee`, the find options `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint*`, `-fls`, the long options `--output`, `--pre`, `--exec`, `--compress-program`, any short option cluster containing `o` (`-o`, `-uo`, `-oFILE`), an attached `-p` value (`-psecret`), the word `kill`, `rg --hostname-bin` or `git --show-signature` (both run a program).
   - It also takes the full check when the call names the agent's own config or ThumbGate's files (`.claude`, `.thumbgate`, `.cursor`, `.codex`, `.gemini`, `.githooks`, `settings.json`, `hooks.json`, `thumbgate.json`, `thumbgate/gate-state`, the word `thumbgate`, `gates-engine`, `budget-enforcer`, any `hook` file, anything under a `config/` folder), so self-protect always runs; when it names an outbound API (`graph.microsoft.com`, `slack.com/api`) a password variable, word or connection string (`PGPASSWORD`, `MYSQL_PWD`, `password`, `passwd`, `scheme://user:pass@`), or text that a whole-text hard block refuses even inside a read (`kill`, `pkill`, `killall`, `unset`, `export`, `push`, `drop`, `truncate`, `LANEKEEP`, `postMessage`, `SLACK_`, `TOKEN`), in a shell command or in any other read tool's input; when it names a secret-looking path in any segment (`.env`, `.pem`, `.key`, `id_rsa` and other SSH keys, `.ssh`, `.aws`, `.npmrc`, `.netrc`, `kubeconfig`, `secret`, `credential`); when a learned or owner gate that blocks matches the call: `auto-promoted-gates.json` (thumbs-downs), enabled checks in `lesson-checks.json` (proven lesson checks, which hard-deny by default) and the owner's extra-gates file (`THUMBGATE_EXTRA_GATES` or `~/.config/thumbgate/extra-gates.json`). Every folder the engine might read is checked: `THUMBGATE_FEEDBACK_DIR`, or else `.thumbgate` and `.claude/memory/feedback` under both the payload's cwd and the process cwd, plus the resolved store. A missing file means none; a file that cannot be read or parsed, or a pattern that does not compile, sends the call to the full check; when `THUMBGATE_THUMBS_DOWN_BLOCKS=1`; under strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live`); and when `THUMBGATE_HARD_BLOCK_GATES` is set (token-shunt, an opt-in gate, targets `Read`).
   - On the fast path, two checks still run: the secret scanner on the normalized input (a hit sends the call to the full check, which decides exactly as before: secret values in the call are denied; a plain local read of a secret file gets the engine's existing warning) and the canary gate (a hit also sends it to the full check). Unknown verbs always take the full check.
   - `THUMBGATE_HOOK_FAST_PATH=0` turns the fast path off.
2. **Time budget with a hard-block floor.**
   - Claude Code: `gate-check-core.evaluateGateCheckBudgeted` races the full check against `THUMBGATE_HOOK_BUDGET_MS` (default 1500 ms, well under the hook's own timeout and long enough for a cold engine load, about 130 ms here). On timeout the blocking floor decides alone: a hard block denies; otherwise the call is allowed with a one-line note and a `TIMEOUT` line in the block log, and the shell command is recorded (`rememberAllowedShellCommand`) so a later thumbs-down names it. A full check that throws is treated the same way (the floor decides). If the floor throws, or the engine cannot even be loaded, the call is denied. A call that changes the agent's own config or hooks (`settings.json`, `hooks.json`, `.claude/`, `.cursor/` and the like) is denied on timeout rather than allowed, because the full check may have asked for the owner's approval and the floor alone cannot ask. Under strict mode every timeout denies, because approval gates (production deploys, migrations, privileged containers, permission changes) refuse there and only the full check applies them. The Cursor MCP gate follows the same two rules. After printing, the process exits, which stops the full check where it was; its remaining writes (lesson exposure logs, stats) are skipped for that call.
   - Cursor MCP sends: `runCursorMcpGate` races the full check against `THUMBGATE_CURSOR_MCP_BUDGET_MS` (default 2500 ms, leaving room under Cursor's 10 s limit for start-up and the floor). On timeout, or if the full check throws, the floor decides; if the floor throws, the send is denied. The hook keeps `failClosed: true`, so a synchronous hang that a timer cannot interrupt still ends in a deny at Cursor's 10 s limit rather than an allow. Denies and timeouts go to the block log.
   - Cursor shell: the existing child-process budget drops from 6000 to 2500 ms; its floor child and `failClosed` are unchanged.
3. **No lesson lookup on PreToolUse.** `gate-check-core` passes `skipLessons` to `gates-engine.runAsync` (whose body is `runAsyncCore`) unless `THUMBGATE_HOOK_LESSONS=1`; `hook-pre-tool-use.js` does the same. Lessons go in once per prompt through `prompt-lessons.js` (UserPromptSubmit), which is already project-scoped and capped at 3. When per-call lessons are turned back on, `runAsyncCore` now passes the call's `cwd`, so retrieval is project-scoped.
4. **Thumbs-down is a note by default.**
   - `gates-engine.earnedHardBlock` counts `HARD_DENY_GATE_KEYS` only when `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. The gate is still written, still checked against past safe calls before it is saved (the existing regression check in `auto-promote-gates.js`), and shown as a warning.
   - The message right after a thumbs-down (`feedback-loop.repeatEnforcementFor`) now asks `gateBlocks(id)` and says truthfully whether the command will be refused or only warned, with the setting that turns refusal on.
   - Learned claim rules in `claim-gate-stop.js` are logged, not enforced, unless `THUMBGATE_LEARNED_CLAIM_RULES=block`.
   - Decision record: `docs/decisions/2026-12-01-one-thumb-blocks.md`, section 6.
5. **Claims judged on actions.**
   - `deploy-proof-gate.evaluateDeployProof(text, { calls })` fires only when (a) this turn ran a deploy action, (b) the reply claims a deploy, and (c) either no health or status read followed the deploy, or the reply itself shows that read failing (`FAILURE_RE`: a 4xx/5xx, connection refused, `"status":"down"`), and (d) the reply does not itself carry the proof (`findDeployEvidence`: pasted health output naming the live version). Deploy actions: `git push`, `gh pr merge`, `gh api .../merge`, `npm|pnpm|yarn|bun run deploy|release|ship|publish`, `make deploy`, a `*deploy*.sh` script, `kubectl apply`, `helm upgrade`, `terraform apply`, `aws ecs update-service` and similar, `npm publish`, and MCP tools whose names contain deploy, publish or release, or are `merge_pull_request` / `merge_pr`. Health reads: `curl`, `wget`, `httpie`/`xh` (and `http GET ...`), `gh run view|watch|list`, `gh pr checks|view`, `gh api`, `kubectl rollout status|get|describe`, `helm status`, `aws ... describe|get|wait|list`, `railway|fly|vercel|netlify|heroku status|logs|inspect|ps|info`, `npm view`, `gcloud ... describe|list`, a `/health`, `/status` or `/ready` URL, and any tool whose name contains `status`, `fetch`, `health`, `navigate`, `get_page` or `get_logs` (see `HEALTH_TOOL_RE`). Any of them after a deploy clears the check (see the accepted false negatives). After a real deploy, "deployed to STAGE" counts as a claim.
   - `hook-stop-anti-claim.js` reads the whole turn (`claim-gate-stop.collectTurns`), drops text inside quotes, and skips a match preceded in the same sentence by a negation (`not`, `nothing`, `never`, `no`, `n't`) or a hypothetical (`if`, `would`, `once`, `when`) or ending in `?`. It no longer matches the bare words `deployed` and `live`. The completion reminder fires only when the turn ran no check; planning tools and plain reads (`Read`, `Grep`, `Glob`, `LS`, `TodoWrite`) do not count as checks.
6. **Block log** (`scripts/block-log.js`). `~/.thumbgate/blocks.log` (or `THUMBGATE_BLOCK_LOG`; `0` turns it off) gets one line per decision: `ISO DECISION gate host tool "what" | why: reason`. DECISION is `BLOCK` or `DENY` (refused), `TIMEOUT` (allowed by the floor after the budget), or `NOTE` (a learned claim rule that was only logged). The text is redacted with `secret-scanner.redactText` on the whole text first; then short passwords below the scanner's thresholds (a `-p` value, the Postgres and MySQL password variables, `password=`, `--password`, `*secret=`, `*token=`, the password in `scheme://user:pass@`) and any remaining run of 24 or more token characters are masked; then the line is shortened at a word boundary. The file is created with mode 0600 and rolls over at 1 MB. Written by `gate-check`, the plugin PreToolUse hook, the Cursor shell and MCP gates, and the Stop hooks. `thumbgate blocks --log` prints it (`scripts/block-report.js`).

Also:
- `lesson-effect.ineffectiveLessons` retires a lesson that was shown at least 3 times when the same mistake followed it 3 or more times, or followed half its showings (`minRepeats`, `minRate`).
- `lesson-consolidate.scheduleAuto`, called from the UserPromptSubmit handler in `bin/cli.js` (`hook-auto-capture`), runs consolidation in a detached background process at most once a day. It is off under a test runner, in CI, or with `THUMBGATE_AUTO_CONSOLIDATE=0`.
- The VS Code extension's `engines.vscode` goes to `^1.96.0`. Its only newer API use (`vscode.lm.registerMcpServerDefinitionProvider`) is already guarded. The next release tag runs `.github/workflows/publish-ide-marketplace.yml`, which publishes to Open VSX; Cursor's gallery picks it up from there.

## Alternatives

- **Cache verdicts per (tool, input) per session.** Rejected for non-read calls: the engine records state on every call (the last allowed shell command, which a later thumbs-down names; staged-secret scans on commit), and a cached allow would skip those writes. The fast path gets the same win for reads, where those writes do not apply.
- **A real shell parser for the fast path** instead of a verb list and a rejection pattern. More precise, but a parser bug would open the same hole; the list-and-reject approach fails toward the full check for anything it does not recognize.
- **A long-lived daemon** for the warm engine (about 10 ms per call in `scripts/hook-latency-bench.js`). Larger change with its own failure modes (stale code after an update, socket permissions); left for a later design.
- **Keep thumbs-down refusals, but match tighter** (exact input only). The refused calls in the report were near-identical to the thumbed-down ones, so tighter matching would still refuse them.
- **Run the Claude Code check in a child process** with a hard deadline, as the Cursor shell gate does. It costs a second Node start (about 20 ms) on every call, which works against the latency target; Claude Code's own hook timeout bounds a synchronous hang instead.
- **Deploy proof: keep word matching but drop quotes and negations.** It still fires on any mention of a deploy in a turn that ran none, which was the main complaint.
- **Raise Cursor's timeout instead of budgeting.** It hides the stall rather than removing it.

## Risks and mitigations

- **Fast path lets a write through.** Mitigated by the verb list (no verb that runs programs or writes a named file), the rejection pattern on quoted and unquoted text, the protected-path check and the fixtures in `tests/field-feedback-2026-12-04.test.js` (backgrounding, grouping, `uniq`, `sort -o`, `find -fls`, `sed -i` and `sed -e`, quoted options, `git log -p`, `cmd` and `target_file` spellings, secret paths after `&&`, connection strings and inline passwords, `echo`, `kill` and outbound-API text, `tree -H`, `rg --hostname-bin`, a learned blocking gate on a read). Residual risk: a listed read verb with a write or exec option not yet known to us.
- **Runtime hand-off first.** The CLI hands off to a newer installed runtime before the fast path runs (two small file reads), so an older copy never answers with older rules.
- **Background consolidation and feedback writers.** The daily pass is claimed with an exclusive lock file (stale after 1 hour). Just before swapping in the rewritten `memory-log.jsonl` it re-reads the file: lines appended since its snapshot are carried over, and any other change makes the pass give up and leave the file alone. The remaining window is the rename itself.
- **The budget stops waiting, not computing.** A check that is busy matching (measured: an 80 KB padded command took 77 s under strict mode, on main as well) holds the CPU, so the timer cannot fire. Not made worse here; capping input size before matching is the follow-up.
- **Some refusals on read text.** The full check refuses a few pure reads because of text inside them (for example a `grep` for a force-push string). The fast path sends the common ones to the full check (the list above); any it misses is a read that cannot act, so allowing it is not a safety loss.
- **Fewer reads take the fast path** after the character limit (any read with quotes, `=` or a URL now pays the full check, about 130 ms). Accepted: safety first; the common reads (`ls`, `cat file`, `grep -rn word dir`, `git status`, Read/Grep/Glob on plain paths) stay fast.
- **The Cursor PreToolUse catch allows on an internal error** (pre-existing, unchanged here). The Claude Code path denies on any internal error: a floor or engine error inside the budgeted check, and an unreadable payload or a check that fails to load in the CLI's `gateCheck` (printed as a deny with a `[ThumbGate Error]` reason). The Cursor shell and MCP paths deny too.
- **An unrelated health read after a deploy** (any `curl` of a status URL) clears the deploy-proof check. Accepted: the check catches the common failure, a deploy with no read at all.
- **`git status` honors `core.fsmonitor`**, which can run a program from repository config. Accepted: the same repository config already runs hooks on every commit; listed so it is not forgotten.
- **Budget timeout skips non-hard-block gates for that call.** Hard blocks still run through the floor, and a floor failure denies. Logged as `TIMEOUT`.
- **Existing Cursor installs** keep their MCP hook entry as it is; earlier releases already wrote it with `failClosed: true`, so nothing needs upgrading.
- **A synchronous hang in Claude Code's hook** cannot be interrupted by the in-process timer. Claude Code's hook timeout ends it (and lets the call through, as it did before this change). The Cursor MCP hook stays `failClosed`.
- **Thumbs-down no longer refuses.** A repeated harmful command that is not a default hard block now runs with a warning. Mitigated by the truthful message, by lesson-to-check enabling a real block after 3 repeats, and by `THUMBGATE_THUMBS_DOWN_BLOCKS=1`.
- **Block log leaks a secret.** Mitigated by redacting the whole text before shortening, masking short passwords and long tokens, and mode 0600.

### Deploy-proof false negatives accepted

- A deploy in one turn and the claim in the next turn: not caught (only the current turn is read).
- A deploy run by a subagent or a CI job the agent did not start: not caught.
- A deploy through a script whose name does not contain deploy/release/ship/publish: not caught.
- A health read that ran but whose failure is not quoted in the reply: treated as checked.

These are the cost of not firing on words. The rate is not measured yet; the block log's `deploy-proof` lines make it measurable.

## Files

- `bin/cli.js`: runtime hand-off first, then the fast path, both before the command switch; the fast path's cached stdin passed to `gateCheck`; `gateCheck` denies on an internal error; budgeted gate-check and block log; daily lesson consolidation in `hook-auto-capture`; Cursor shell denies logged; Cursor MCP errors deny.
- `scripts/read-only-fast-path.js` (new): plan item 1.
- `scripts/block-log.js` (new): plan item 6.
- `scripts/block-report.js`: `thumbgate blocks --log`.
- `scripts/gate-check-core.js`: skip lessons, budget, timeout floor.
- `scripts/gates-engine.js`: `thumbsDownBlocks`, project-scoped lessons, `skipLessons`.
- `scripts/hook-pre-tool-use.js`: fast path, lessons opt-in, block-log line.
- `scripts/hook-stop-anti-claim.js`: whole turn, quote and negation handling, action-based deploy check.
- `scripts/deploy-proof-gate.js`: deploy actions and health reads.
- `scripts/claim-gate-stop.js`: learned claim rules log only.
- `scripts/feedback-loop.js`: truthful message after a thumbs-down.
- `scripts/cursor-shell-gate.js`: MCP budget and floor, shell budget 2500 ms.
- `scripts/runtime-delegate.js`: pass already-read stdin to the newer runtime.
- `scripts/lesson-effect.js`, `scripts/lesson-consolidate.js`: retirement and daily consolidation.
- `plugins/vscode-extension/package.json`: `engines.vscode`.
- `package.json`: ship the two new scripts; `test:field-feedback`.
- `docs/decisions/2026-12-01-one-thumb-blocks.md`, `README.md`, `public/index.html`, `public/guide.html`, `public/guides/thumbgate-questions-answered.html`: describe the new defaults.
- Tests: `tests/field-feedback-2026-12-04.test.js` (new), `tests/deploy-proof-gate.test.js`, `tests/hook-stop-anti-claim.test.js`, `tests/claim-gate-rules.test.js`, `tests/thumbs-down-enforcement.test.js`, `tests/thumbs-down-loop-e2e.test.js`, `tests/hard-deny-tenant-scope.test.js`, `tests/cursor-gate-budget.test.js`, `tests/repeat-mistake-blocks.test.js`, `tests/landing-page-claims.test.js`.

## Detailed Implementation Plan

1. `read-only-fast-path.js`: `READ_ONLY_TOOLS`, `SHELL_TOOLS`, `READ_VERBS`, `GIT_READ_SUBCOMMANDS`, `UNSAFE_SHELL`, `PROTECTED_TEXT`; `isReadOnlyShellCommand` (rejection checks on the text with and without quotes, then split on `&&`, `||`, `;`, `|`, newline; `git` reads refuse patch options); `fastPathAllowed(env)`; `decideReadOnly(input, env)` (normalize, classify, protected-path check, secret scan, canary) returning `'{}'` or `null`; `tryFastPath()`, which reads stdin once and caches it (`stdinText`, `hasConsumedStdin`).
2. `bin/cli.js`: before the command switch, first call `runtime-delegate.delegateIfNewer()`, which runs a newer installed copy of ThumbGate when there is one (stdin passes straight through); then, for `gate-check`, call `tryFastPath()` and exit 0 with its output when non-null. `gateCheck()` reuses the cached stdin, calls `evaluateGateCheckBudgeted` and `block-log.logHookVerdict` (the one block-log line per decision), and prints a deny if anything in it throws.
3. `gate-check-core.js`: `skipLessons`, `DEFAULT_HOOK_BUDGET_MS`, `hookBudgetMs`, `timeoutVerdict` (floor; deny on floor error; record the command; TIMEOUT line), `evaluateGateCheckBudgeted` (a rejected full check goes to `timeoutVerdict`).
4. `gates-engine.js`: `thumbsDownBlocks(env)`; `earnedHardBlock` adds `HARD_DENY_GATE_KEYS` only when it is true; `runAsyncCore` passes `cwd` to lesson retrieval and skips it when `skipLessons`.
5. `hook-pre-tool-use.js`: fast path first, lessons only with `THUMBGATE_HOOK_LESSONS=1`, a block-log line in `block()`.
6. `deploy-proof-gate.js`: `DEPLOY_ACTION_RE`, `DEPLOY_TOOL_RE`, `HEALTH_READ_RE`, `HEALTH_TOOL_RE`, `isDeployAction`, `isHealthRead` (a deploy is never a read), `deployActionState`; `evaluateDeployProof` as in plan item 5.
7. `hook-stop-anti-claim.js`: `readCurrentTurn`, `firstAssertedMatch`, `NON_CHECK_TOOLS`, `logClaimDecision`; pass the turn's calls to `evaluateDeployProof`.
8. `claim-gate-stop.js`: learned rules go to `noted` unless `THUMBGATE_LEARNED_CLAIM_RULES=block`; `main` logs noted rules to the block log.
9. `feedback-loop.js`: in `repeatEnforcementFor`, check `gateBlocks(auto.id)` before saying a command is blocked.
10. Cursor: `cursor-shell-gate.runCursorMcpGate` races `runAsync` against `mcpBudgetMs`, falls back to `evaluateBlockingFloor`, denies when the floor throws, logs denies and timeouts; `DEFAULT_BUDGET_MS` 2500; `bin/cli.js cursor-gate` logs denies; `cursor-mcp-gate` denies when the gate itself throws.
11. Lessons: `minRepeats` in `ineffectiveLessons`; `scheduleAuto` after prompt lessons.
12. Tests listed under Files; run them plus the hook, Cursor, claim, feedback and lesson suites.
13. Measure: median of 20 runs per tool of `node bin/cli.js gate-check` in the `gate-verdict-diff` sandbox (a throwaway home and project folder), on `origin/main` and on this branch.

## Results

Median of 20 runs, clean sandbox, `node bin/cli.js gate-check` (Node start alone: 20 ms). "After" is the final code, with every check above in place:

| Call | Before | After |
| --- | --- | --- |
| `Read` README | 129 ms | 36 ms |
| `Bash ls -la` | 148 ms | 38 ms |
| `Bash npm test` | 126 ms | 121 ms |
| `Edit` | 127 ms | 118 ms |

Fixtures: all must-not-fire and must-still-fire cases from the report pass, plus the adversarial cases above.

## Accepted trade-offs

- Non-read calls still cost about 130 ms in a clean sandbox (Node start plus module load), above the 50 ms target. The field's 370 ms included per-call lesson lookup, which is now gone; a daemon (see Alternatives) is the route to the last 100 ms.
- A thumbs-down no longer refuses the call by default.
- On a budget timeout, non-hard-block gates are skipped for that one call, and the interrupted full check's remaining writes are skipped.
- The fast path trusts a fixed verb list and rejection pattern; unknown verbs take the full path, but an unlisted write flag on a listed verb would not.
- The deploy-proof false negatives listed under Risks.

<!-- design-review
verdict: GO
doc_sha256: c0a4b7e6eb2397e257473aa1c4ee6303a94b9d8460490e5bf48e446fdb917161
author_run: session:session_01XTbxEWCVczafU5txzVP9tB
stamped_at: 2026-12-04T20:06:18Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-04-field-feedback-a-plus/comprehension.md
report_sha256 comprehension: 60668976ca16165f0989151cc703744abfae77bcab52411dc0f8e837afe5ae4f
review adversarial: docs/designs/reviews/2026-12-04-field-feedback-a-plus/adversarial.md
report_sha256 adversarial: e34868f0bb069cd11d7d16cb341b0e1059511beb70aec617dcfa54803e3ae8c7
review readiness: docs/designs/reviews/2026-12-04-field-feedback-a-plus/readiness.md
report_sha256 readiness: 03d01babfbac304d8489ad9ca677b799a173c7af71aa0030b686ffeafb7c75b9
-->
