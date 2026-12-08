# Cursor hooks answer reads without loading the engine, and run it with the one-shot options

## Terms

**Cursor hooks** are the three entries Cursor calls before a tool runs: `cursor-gate` (shell, `beforeShellExecution`), `cursor-mcp-gate` (`beforeMCPExecution`) and `cursor-pretool` (`preToolUse`, which reuses the other two). **The engine** is `scripts/gates-engine.js` (about 430 modules loaded on first `require`). **The fast path** is `decideReadOnly` in `scripts/read-only-fast-path.js`: it answers a read after the secret, canary and learned-block floors, without loading the engine. **One-shot options** are `{ lexicalLessons, skipLessons }` that `scripts/gate-check-core.js` already passes to `runAsync` for the Claude Code hook.

## Problem

On Igor's Mac, `~/.thumbgate/blocks.log` holds 1,310 `TIMEOUT` lines, all gate `cursor-mcp-budget` (1 on 6 Dec, 569 on 7 Dec, 739 on 8 Dec by 10:45 AM ET). Each one means the full check did not answer within 2,500 ms and the call was allowed on the hard-block floor alone, so the send was not fully checked (field audit, 8 Dec 2026, verified against `main` 43dd951). Three causes are in code:

1. `runCursorMcpGate` (`scripts/cursor-shell-gate.js`) and `runCursorShellGate` call `runAsync(input)` with no options. The Claude Code hook passes `{ lexicalLessons: true, skipLessons: true }` (`scripts/gate-check-core.js`) so a one-shot process neither loads the dense embedding model (about 250 to 450 ms) nor builds per-call lessons, which the prompt hook delivers once per prompt. Cursor's hooks pay both costs on every call.
2. Only `gate-check` goes through the fast path (`bin/cli.js` guards `tryFastPath()` with `argv[2] === 'gate-check'`). A Cursor `ls`, a `Read`, or an MCP `list_tabs` cold-loads the engine like a deploy would.
3. The MCP gate races `runAsync` against a timer inside one process (`Promise.race`). A synchronous module load cannot be preempted, so under load (Mac load average 5.5 to 9.9, four `thumbgate serve` processes) the engine alone burns the 2,500 ms budget.

Cause 3 (process multiplication) is not fixed here: it is a separate change (warm daemon, design `2026-12-01-warm-gate-daemon.md`). This change removes the work that does not need doing, which is most of the cold start.

## Goals and non-goals

Goals: a read-only call in a Cursor hook never loads the engine; every call that does load it runs with the same options the Claude Code hook uses; no check that denies today stops denying.

Non-goals: moving the MCP check into a child process, collapsing `thumbgate serve`, dashboard surfacing of timeouts, changing the 2,500 ms budget, any change to what a gate matches.

## Plan

1. **Shared options.** Extract the option logic in `evaluateGateCheck` into `hookRunOptions(env)` in `scripts/gate-check-core.js` and export it. Same env switches (`THUMBGATE_HOOK_DENSE_LESSONS`, `THUMBGATE_HOOK_LESSONS`, `THUMBGATE_STRICT_KNOWLEDGE_CONFLICT`), same result, one source.
2. **Use it in Cursor.** `runCursorShellGate` and `runCursorMcpGate` call `runAsync(input, hookRunOptions(env))`. Behaviour change: per-call lessons no longer ride on a Cursor tool call (they never did on Claude Code; the Cursor prompt hook `cursor-prompt` delivers them), and lesson ranking is lexical. Gates do not read lessons to deny, except under strict knowledge-conflict mode, which `hookRunOptions` already keeps on.
3. **MCP fast path.** In `read-only-fast-path.js`, `isReadOnlyMcpTool(name)` is true for `mcp__<server>__<tool>` when `<tool>` starts with a read verb (`get`, `list`, `read`, `search`, `find`, `describe`, `query`, `fetch`, `lookup`, `view`, `count`, `retrieve`, `inspect`, `whoami`, `status`) and contains no write or send word (`send`, `post`, `create`, `delete`, `update`, `write`, `set`, `run`, `exec`, `upload`, `remove`, `click`, `type`, `navigate`, `submit`, `approve`, `merge`, `push`, `publish`, `reply`, `forward`, `trash` and similar). `isReadOnlyCall` accepts it, so `decideReadOnly` applies its existing floors: protected-text scan of the arguments, learned-block patterns, secret scan, canary. Because `scanHookInput` only reads file paths, shell text and content fields, `decideReadOnly` also runs `scanText` over the MCP arguments, so a read that carries a key to another service still takes the full check. Strict mode, `THUMBGATE_HARD_BLOCK_GATES`, thumbs-down blocks and `THUMBGATE_HOOK_FAST_PATH=0` already turn the fast path off.
4. **Wire it in the Cursor hooks.** `runCursorMcpGate` calls `decideReadOnly` on the converted input before it arms the timer or loads the engine, and returns `{ permission: 'allow' }` on `'{}'`. `runCursorShellGateBudgeted` does the same before spawning its child, so a plain `ls` or `git log` pays no child process.
5. **Tests** in `tests/cursor-hook-fast-path.test.js`: the read-only name classifier (accepts and rejects), the MCP gate skips the engine for a read, runs it with the one-shot options for a send, runs it for a read whose arguments hold a secret, `hookRunOptions` in each env, and the shell gate answers a plain read without a child.

## Alternatives

- **Child process for the MCP check, as the shell gate does.** Preempts a synchronous hang, but costs a spawn on every call and does not remove the cold load. Left for the warm-daemon change.
- **Raise the budget.** Hides the timeouts, still leaves a Cursor call slow, and the budget exists because Cursor kills a hook at 10 s.
- **Allow every MCP tool by name allowlist from config.** More precise, needs per-server upkeep. The verb rule is a default; a name that matches a write word is never fast-pathed.
- **Fast-path by server.** A trusted-server list would have to be maintained and could be abused by a tool named like a trusted one.

## Risks and accepted trade-offs

- A read-named MCP tool that writes (a badly named tool such as `get_and_post`). The write-word list catches the common ones; secrets and learned-block patterns still apply, and the outbound-send gates stay on every other call. Accepted: the same trust model as `Read` and `Grep`.
- A thumbs-down hold or send rule written for a read-verb MCP tool is skipped unless `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. Same as `Read`, accepted.
- Lessons no longer appear in Cursor tool-call context. They are delivered once per prompt by `cursor-prompt`, as on Claude Code.
- The Cursor call is audited as `read-only-fast-path` allow like the Claude Code fast path.

## Files

- `scripts/gate-check-core.js` (add and export `hookRunOptions`, use it)
- `scripts/cursor-shell-gate.js` (use `hookRunOptions`; fast path in `runCursorMcpGate` and `runCursorShellGateBudgeted`)
- `scripts/read-only-fast-path.js` (`isReadOnlyMcpTool`, MCP argument scan)
- `tests/cursor-hook-fast-path.test.js` (new)
- `docs/designs/2026-12-08-cursor-hook-fast-path.md` (this document)

## Detailed Implementation Plan

1. In `scripts/gate-check-core.js`, move the `lexicalLessons` / `strictKnowledge` / `skipLessons` block above `evaluateGateCheck` into `function hookRunOptions(env = process.env)` returning `{ lexicalLessons, skipLessons }`; `evaluateGateCheck` destructures it. Export it.
2. In `scripts/read-only-fast-path.js`, add `MCP_READ_VERB`, `MCP_WRITE_WORD`, `isReadOnlyMcpTool`; call it first in `isReadOnlyCall` after the `READ_ONLY_TOOLS` check; export it. In `decideReadOnly`, after the `scanHookInput` check, return `null` when the tool is a read-only MCP tool and `scanText(JSON.stringify(toolInput))` detects a secret.
3. In `scripts/cursor-shell-gate.js`, add `readOnlyFastAllowed(input, env)` (try/catch, false on any error). `runCursorShellGate`: `runAsync(input, hookRunOptions(env))`. `runCursorMcpGate`: return allow when `readOnlyFastAllowed`, else `runAsync(input, hookRunOptions(env))` inside the race. `runCursorShellGateBudgeted`: return allow when `readOnlyFastAllowed(cursorPayloadToPreToolUse(payload))`.
4. Add the test file. Run `node --test tests/cursor-*.test.js tests/read-only-fast-path*.test.js tests/gate-check*.test.js` and `npm run test:ci` subset the repo's ship gate selects.
5. After release, on the Mac: `thumbgate blocks --log` count of `cursor-mcp-budget` TIMEOUT lines per day before and after.
