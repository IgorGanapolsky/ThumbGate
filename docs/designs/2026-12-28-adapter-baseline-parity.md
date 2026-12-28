# Design Doc: the same security baseline on every host adapter

## Problem

ThumbGate's security baseline (`scripts/security-baseline.js`) is a deterministic floor applied after the gate engine on Claude Code, Cursor, Pax and Kiro. Two adapters, Freehand and the Claude Agent SDK, return the engine verdict without it, so a call the baseline would stop on the other hosts is allowed there. In Pax code mode (`run_code`) the Python snippet is checked as one command string, so a shell command written inside it is not checked like a shell call. Pax and Kiro self-protection recognises a changing command (`rm`, `mv`) only when written bare, not with a directory path.

## Goals and non-goals

Goals: one verdict rule across hosts; each fix covered by a test that fails without it. Non-goals: reading commands built at run time in code mode; changing the baseline rules; changing the engine.

## Plan

Terms: the gate engine (`scripts/gates-engine.js`) judges one tool call. `applyBaseline` (`scripts/security-baseline.js`) takes the engine's verdict text and returns it unchanged, or with a baseline deny, ask or warning. `finalVerdict` (`scripts/pax-hook-gate.js`) calls `applyBaseline`, then turns the findings a host without an approval prompt cannot ask about into blocks (self-unblock, guard tampering, unparsable or oversized commands, catastrophic denies); a plain baseline ask stays an allow on those hosts, as it already does on Pax and Kiro. Pax is a coding agent whose code mode (`run_code`) runs a Python snippet that can call `shell("...")`.

1. Freehand has no approval prompt, so after the engine it takes `finalVerdict`, the step Pax and Kiro already use.
2. The Claude Agent SDK adapter passes the engine verdict (JSON text) through `applyBaseline` and parses the result. It keeps ask verdicts for the SDK's own permission flow; a failure still fails open unless `THUMBGATE_SDK_FAIL_CLOSED=1`.
3. Pax code mode: the whole snippet gets `finalVerdict` as before the change; in addition, each string literal passed to `shell(...)` or `bash(...)` (single or double quoted, Python escapes \n \t \r \xNN \uNNNN decoded) is run through the engine and `finalVerdict` as a `Bash` call, and the first block stands. More than 50 such calls fail closed with a block. A command built at run time (f-string, variable, concatenation, triple quotes) is not read and stays the known limit.
4. Pax and Kiro self-protection: `SHELL_MUTATION_RE` accepts a directory prefix before the changing command (`/bin/rm`) and requires that the command is not followed by `.`, `/` or `-`, so a path such as `docs/install.md` is not read as `install`.

## Alternatives considered

- Block every code-mode snippet that calls `shell`: too many false blocks for ordinary code-mode work.
- Parse the Python properly: a second parser to keep in step for little gain; literals cover the written-out case and run-time-built commands stay the known limit.
- Leave Freehand and the SDK as engine-only: keeps the gap.

## Detailed Implementation Plan

1. `scripts/freehand-hook-gate.js`: after `runAsync`, set `verdict = require('./pax-hook-gate').finalVerdict(verdict, input, { host: 'freehand' })` before `verdictToFreehand`.
2. `adapters/claude-agent-sdk/index.js`: in `preToolUse`, serialise the engine result, call `applyBaseline(text, input, { env, host: 'claude-agent-sdk' })`, parse it. The existing catch (fail open unless `THUMBGATE_SDK_FAIL_CLOSED=1`) is unchanged.
3. `scripts/pax-hook-gate.js`: add `CODE_SHELL_CALL_RE`, `pyUnescape` and `codeShellCommands(code)` (exported; sets `tooMany` past 50); in `runPaxGate`, for `run_code` apply `finalVerdict` to the whole snippet, deny with `shell-too-many-possibilities` when `tooMany`, then loop the literals, run the engine on `{ ...input, tool_name: 'Bash' }`, apply `finalVerdict`, stop at the first block.
4. `scripts//pax-hook-gate.js` and `scripts/kiro-hook-gate.js`: `SHELL_MUTATION_RE` gets `(?:[^\s;|&'"`]*[\\/])?` before the command alternation and `(?![./-])` after its word boundary.
5. Tests: `tests/freehand-hook-gate.test.js`, `tests/claude-agent-sdk-adapter.test.js`, `tests/pax-hook-gate.test.js`, `tests/kiro-hooks.test.js`, each added case fails on the old code (checked for Freehand and the SDK; the Pax and Kiro cases exercise new behavior and are asserted directly). Cases: holds release/off blocked and holds list allowed (Freehand); `holds release` through the SDK not allowed; code mode with a literal, a `command=` literal, an escaped newline, 51 calls (block) and 5 calls (allow); `/bin/rm`, `/usr/bin/env /bin/mv`, `cd p && /bin/rm` blocked and `/bin/cat`, `docs/install.md`, `src/mv/a.txt` allowed (Kiro).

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
- Code mode cost: at most 50 extra engine runs per snippet, each a normal gate call (a few hundred ms); more than 50 is a block, not a skip. Freehand's final step is synchronous and sits outside its time budget; it takes milliseconds on normal commands.
- Freehand users will now see blocks they did not see before, the same ones Pax and Kiro users already see. The release notes say so.
- Run-time-built commands in code mode remain unread: this narrows the gap, it does not close it.
- A directory-prefixed word wrongly read as a changing command: the prefix must be one unbroken token ending in a slash and followed by the exact command name; `/bin/cat` stays allowed (tested).
