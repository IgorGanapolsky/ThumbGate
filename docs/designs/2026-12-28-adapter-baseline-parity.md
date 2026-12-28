# Design Doc: the same security baseline on every host adapter

## Problem

ThumbGate's security baseline (`scripts/security-baseline.js`) is a deterministic floor applied after the gate engine on Claude Code, Cursor, Pax and Kiro. Two adapters, Freehand and the Claude Agent SDK, return the engine verdict without it, so a call the baseline would stop on the other hosts is allowed there. In Pax code mode (`run_code`) the Python snippet is checked as one command string, so a shell command written inside it is not checked like a shell call. Pax and Kiro self-protection recognises a changing command (`rm`, `mv`) only when written bare, not with a directory path.

## Goals and non-goals

Goals: one verdict rule across hosts; each fix covered by a test that fails without it. Non-goals: reading commands built at run time in code mode; changing the baseline rules; changing the engine.

## Plan

1. Freehand cannot show an approval prompt, so after the engine it takes the same final-verdict step Pax and Kiro use (`finalVerdict` in `scripts/pax-hook-gate.js`, exported already).
2. The Claude Agent SDK adapter passes the engine verdict through `applyBaseline` before returning it.
3. Pax code mode: read the string-literal commands out of `shell(...)` / `bash(...)` calls in the snippet (`codeShellCommands`, at most 50) and run each through the engine and `finalVerdict` as a `Bash` call. The first block stands. A snippet with none keeps the old whole-snippet check.
4. Pax and Kiro self-protection: allow an optional directory prefix before the changing command in `SHELL_MUTATION_RE`.

## Alternatives considered

- Block every code-mode snippet that calls `shell`: too many false blocks for ordinary code-mode work.
- Parse the Python properly: a second parser to keep in step for little gain; literals cover the written-out case and run-time-built commands stay the known limit.
- Leave Freehand and the SDK as engine-only: keeps the gap.

## Detailed Implementation Plan

1. `scripts/freehand-hook-gate.js`: after `runAsync`, set `verdict = require('./pax-hook-gate').finalVerdict(verdict, input, { host: 'freehand' })` before `verdictToFreehand`.
2. `adapters/claude-agent-sdk/index.js`: in `preToolUse`, serialise the engine result, call `applyBaseline(text, input, { env, host: 'claude-agent-sdk' })`, parse it. The existing catch (fail open unless `THUMBGATE_SDK_FAIL_CLOSED=1`) is unchanged.
3. `scripts/pax-hook-gate.js`: add `CODE_SHELL_CALL_RE` and `codeShellCommands(code)` (export it); in `runPaxGate`, for `run_code` loop the commands, build `{ ...input, tool_name: 'Bash', tool_input: { command } }`, run the engine, apply `finalVerdict`, stop at the first block.
4. `scripts/pax-hook-gate.js` and `scripts/kiro-hook-gate.js`: `SHELL_MUTATION_RE` gets `(?:[^\s;|&'"`]*[\\/])?` before the command alternation.
5. Tests: `tests/freehand-hook-gate.test.js`, `tests/claude-agent-sdk-adapter.test.js`, `tests/pax-hook-gate.test.js`, `tests/kiro-hooks.test.js`, each added case failing on the old code (checked for Freehand and the SDK).

## Files

- `scripts/freehand-hook-gate.js`
- `scripts/pax-hook-gate.js`
- `scripts/kiro-hook-gate.js`
- `adapters/claude-agent-sdk/index.js`
- `tests/freehand-hook-gate.test.js`
- `tests/claude-agent-sdk-adapter.test.js`
- `tests/pax-hook-gate.test.js`
- `tests/kiro-hooks.test.js`

## Risks and mitigations

- A harmless call blocked on Freehand: same rules as Pax and Kiro, which already ship; the tests keep `thumbgate holds list` allowed.
- Code mode cost: at most 50 extra engine runs per snippet, each a normal gate call.
- A directory-prefixed word wrongly read as a changing command: the prefix must be one unbroken token ending in a slash and followed by the exact command name; `/bin/cat` stays allowed (tested).
