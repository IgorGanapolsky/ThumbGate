# Cursor hooks answer reads without loading the engine, and run it with the one-shot options

## Terms

**Cursor hooks** are the three entries Cursor calls before a tool runs: `cursor-gate` (shell, `beforeShellExecution`), `cursor-mcp-gate` (`beforeMCPExecution`) and `cursor-pretool` (`preToolUse`, which reuses the other two). **The engine** is `scripts/gates-engine.js` (about 430 modules loaded on first `require`). **The fast path** is `decideReadOnly` in `scripts/read-only-fast-path.js`: it answers a plain read (`Read`, `ls`, `cat`, `git log`) after the secret, canary (a planted decoy file) and learned-block (patterns from thumbs-downs and the owner's extra gates file) floors, without loading the engine. **The floor** is `evaluateBlockingFloor` in the engine: the small set of checks that always deny (secrets, self-protect, catastrophic commands); when the full MCP check times out it alone decides, and anything it does not deny is allowed with a `TIMEOUT` log line. The fast path's checks are a different, earlier gate and are called "fast-path checks" below. **A lesson** is a stored note from a thumbs-up or thumbs-down; `lexicalLessons` ranks lessons by words instead of the dense embedding model (a local model that costs 250 to 450 ms to load), and `skipLessons` leaves per-call lesson retrieval out. **`cursor-prompt`** is the Cursor prompt hook that delivers lessons once per prompt. **One-shot options** are `{ lexicalLessons, skipLessons }` that `scripts/gate-check-core.js` already passes to `runAsync` for the Claude Code hook.

## Problem

The owner's development Mac logged 1,348 `TIMEOUT` lines in `~/.thumbgate/blocks.log` between 6 Dec and 10:45 AM ET on 8 Dec 2026 (739 of them on 8 Dec alone), all gate `cursor-mcp-budget`: the full MCP check did not answer in 2,500 ms and the call was allowed on the hard-block floor alone, so those sends were not fully checked. By tool: `browseros-neo__run` 537, `act` 366, `grep` 160, `wait` 68, `tabs` 47 (1,178 of 1,348, 87 percent), `jira-vault__search_issues` 36, the rest other `browseros-neo` tools. None of the heavy ones is a plain read, so a name-based read fast path for MCP would not help and is out of scope.

Causes found in code (`main` at 81be0a9):

1. `runCursorMcpGate` and `runCursorShellGate` call `runAsync(input)` with no options. The Claude Code hook passes `{ lexicalLessons: true, skipLessons: true }` (`scripts/gate-check-core.js`) so a one-shot process neither loads the dense embedding model nor builds per-call lessons. Cursor pays both on every call. On a clean test machine an MCP call took 133 ms with the options against 158 to 209 ms without them after the engine loaded; on the Mac, with a 6.5 MB embeddings file, a 1.2 MB lesson index and a load average of 5 to 10, it is larger (not measured there).
2. `runCursorMcpGate` races the engine against a 2,500 ms timer in one process. A synchronous module load cannot be interrupted, so under load the budget is gone before the timer can fire. The MCP default (2,500 ms) is a quarter of what Cursor allows (a hook is stopped at 10 s). The load time on the Mac was not measured, so the 5 s budget is an expected, not proven, improvement.
3. Plain shell reads in Cursor (`ls`, `cat`, `git log`) spawn a child that loads the engine; only Claude Code's `gate-check` reaches the read-only fast path.

Not fixed here: four `thumbgate serve` processes and a loaded Mac (warm daemon, `2026-12-01-warm-gate-daemon.md`), a child-process budget for MCP, and surfacing timeouts in the dashboard.

## Goals and non-goals

Goals: every Cursor engine run uses the same one-shot options as Claude Code; the MCP budget fails open less often by using half of Cursor's 10 s limit instead of a quarter; a plain shell read in Cursor skips the child process; no command that is denied today is allowed by this change.

Non-goals: any MCP name-based fast path, changing what a gate matches, the warm daemon, dashboard changes.

## Plan

1. **Shared options.** Extract the option logic in `evaluateGateCheck` into `hookRunOptions(env)` in `scripts/gate-check-core.js`, exported. Table (same as today):

   | env | `lexicalLessons` | `skipLessons` |
   | --- | --- | --- |
   | none set | true | true |
   | `THUMBGATE_HOOK_DENSE_LESSONS=1` | false | unchanged |
   | `THUMBGATE_HOOK_LESSONS=1` | unchanged | false |
   | `THUMBGATE_STRICT_KNOWLEDGE_CONFLICT=1` or `true` | unchanged | false (lessons load, because strict mode denies from lesson retrieval) |
2. **Use it in Cursor.** `runCursorShellGate` and `runCursorMcpGate` call `runAsync(input, hookRunOptions(env))`. Behaviour change: per-call lessons no longer ride on a Cursor tool call, as on Claude Code; `cursor-prompt` (wired by `scripts/auto-wire-hooks.js`) delivers them once per prompt. An older Cursor init without `cursor-prompt` loses lesson context on tool calls; it still gets every deny, because lessons only advise, except under the strict knowledge-conflict switch above, which keeps them. `THUMBGATE_HOOK_LESSONS=1` restores them.
3. **MCP budget.** `DEFAULT_MCP_BUDGET_MS` 2,500 to 5,000. The cap (6,500) and the env override are unchanged; the floor still decides on a timeout and Cursor still kills at 10 s with `failClosed`.
4. **Shell fast path.** `runCursorShellGateBudgeted` first runs `decideReadOnly` on the converted input and returns allow on `'{}'` (its answer for an allowed read), before spawning the child. No new classifier: it is the existing function with its floors (protected-text scan, learned-block patterns, secret scan, canary, strict mode, hard-block opt-ins, thumbs-down opt-in, `THUMBGATE_HOOK_FAST_PATH=0`), so a command that could write, chain, push or touch config still takes the full check. A fast-path allow is not marked as a fallback, so the existing Cursor self-heal still runs as it does for any other allow.
5. **Tests** (`tests/cursor-hook-fast-path.test.js`): `hookRunOptions` for each row above; the MCP gate passes the options to the engine; the MCP default budget is 5,000 and the override wins; a plain `ls` skips the child; and the fast path declines `git push origin main`, `cat .env`, `cat ~/.ssh/id_rsa`, a redirect, `rm -rf build`, and `ls` under strict mode and under `THUMBGATE_HOOK_FAST_PATH=0`.

## Alternatives

- **Name-based fast path for read-named MCP tools.** Built and then dropped on a log check (an earlier draft of this design): 87 percent of the timeouts are `run`, `act`, `grep`, `wait`, `tabs`, which no read-name rule would catch, and a name list over server-defined tools can miss send, query and fetch tools that carry writes.
- **Child process for the MCP check, as the shell gate does.** Preempts a synchronous hang, but costs a spawn per call. Left for the warm-daemon change.
- **Leave the budget at 2,500 ms.** Keeps the fail-open rate seen on the Mac.
- **A Cursor-only off switch.** Rejected: the environment switches listed under Risks already revert each part.

## Risks and accepted trade-offs

- A Cursor install without `cursor-prompt` gets fewer lessons in tool-call context. Accepted: matches Claude Code, denies are unaffected.
- A slow MCP check can hold a call up to 5 s instead of 2.5 s before the floor decides. Accepted: far under Cursor's 10 s, and the alternative is an unchecked send.
- Audit rows for fast-path shell allows read `read-only-fast-path`, as on Claude Code.
- Success is a measured drop of `cursor-mcp-budget` lines per day on the Mac after release, from 739 on 8 Dec (the busiest day; about 450 a day over 3 days). A day under 100 is the target, picked as an eighth of the worst day, not derived; a miss is reported, and the next step is the child-process budget.
- Rollback: `THUMBGATE_CURSOR_MCP_BUDGET_MS=2500` restores the old budget, `THUMBGATE_HOOK_LESSONS=1` and `THUMBGATE_HOOK_DENSE_LESSONS=1` restore per-call lessons, `THUMBGATE_HOOK_FAST_PATH=0` turns the shell fast path off. These are read from the hook's environment, which Cursor may not inherit from a shell. Audit rows for fast-path allows carry `host: cursor` and source `read-only-fast-path`.
- No-regression argument for the shell fast path: it is the existing `decideReadOnly`, fed the same `{ tool_name: 'Bash', tool_input: { command } }` shape Claude Code sends. A command it accepts has only `[A-Za-z0-9_\s./*,+%~&|;-]` characters and read verbs, so default blocking gates that need `push`, `rm`, `curl`, quotes or `:` cannot match it, and protected text (`push`, `drop`, config, hooks, secrets) always falls through. The tests feed Cursor-shaped inputs for each fall-through case.

## Files

- `scripts/gate-check-core.js` (add and export `hookRunOptions`, use it)
- `scripts/cursor-shell-gate.js` (use `hookRunOptions`; MCP default budget; fast path in `runCursorShellGateBudgeted`)
- `tests/cursor-hook-fast-path.test.js` (new)
- `docs/designs/2026-12-08-cursor-hook-fast-path.md` (this document)

## Detailed Implementation Plan

1. In `scripts/gate-check-core.js`, move the options block of `evaluateGateCheck` into `function hookRunOptions(env = process.env)` returning `{ lexicalLessons, skipLessons }`; `evaluateGateCheck` destructures it; export it.
2. In `scripts/cursor-shell-gate.js`: add `readOnlyFastAllowed(input, env)` (try/catch, false on any error, true only when `decideReadOnly(input, env) === '{}'`); `runCursorShellGate` and `runCursorMcpGate` pass `hookRunOptions(env)` to `runAsync`; set `DEFAULT_MCP_BUDGET_MS = 5000`; `runCursorShellGateBudgeted` returns `{ permission: 'allow' }` when `readOnlyFastAllowed(cursorPayloadToPreToolUse(payload), env)`.
3. Add the test file. Run `node --test tests/cursor-*.test.js tests/read-only-fast-path*.test.js tests/gate-check*.test.js tests/design-review*.test.js`, then the full suite through `npm run ship`.
4. After release, run `npx thumbgate blocks --log` on the Mac a day later and count `cursor-mcp-budget` lines.

<!-- design-review
verdict: GO
doc_sha256: d1a34b590155e9794422847cd4c600f6882f093ebba4b26288af2de1add01d6b
author_run: claude-thread-cursor-fast-path
stamped_at: 2026-12-08T16:12:19Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-08-cursor-hook-fast-path/comprehension.md
report_sha256 comprehension: 848edfede7adfe4e13aa805011489207cf646d292681929ae781ce7a73bb5e11
review adversarial: docs/designs/reviews/2026-12-08-cursor-hook-fast-path/adversarial.md
report_sha256 adversarial: 34e730c0073badabbbb63007e1718f84ac1757f2ab6a15f32434ffdc2ffc31db
review readiness: docs/designs/reviews/2026-12-08-cursor-hook-fast-path/readiness.md
report_sha256 readiness: cc5e248fe43f1db3acea46e3e2514be29d81b29f96274efd717d0726dd334106
-->
