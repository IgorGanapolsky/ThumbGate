# Debugging nudge after two failed fixes (TG-18)

* **Author:** Antigravity (Elephant)
* **Status:** Proposed (Revision 3 — resolved Design Critic round-2 Majors and Nits)
* **Date:** 2026-12-19
* **Brief:** [concepts_brief.md](reviews/2026-12-19-tg-18-debugging-nudge/concepts_brief.md)

## Overview

`scripts/three-strikes-gate.js` already blocks a 4th identical failing shell command within 30 minutes (`maxStrikes: 3`). However, agents stuck in a guess-fix loop often alternate between editing a file and running tests (`Edit` -> `Bash` fail -> `Edit` -> `Bash` fail -> `Edit`), never hitting 3 consecutive identical shell runs before making another speculative edit. This design implements Task Board item `TG-18` (adapting the systematic-debugging nudge from `obra/superpowers` v7.1.0, MIT license, into `scripts/three-strikes-gate.js`): after 2 failed fix attempts on the same failing command, hold the next edit until the agent states the root cause.

## Problem

1. Guess-fix loops waste turns and risk compounding regressions because `scripts/three-strikes-gate.js` currently inspects only shell tools (`Bash`, `Shell`, `bash`) and never holds edit tools (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`).
2. Adding a separate gate script and ledger would duplicate stdin parsing, configuration loading, session ledger persistence, window expiry, and hook setup.
3. A naive edit counter would false-positive on normal TDD red-green cycles where an agent writes a new test file first and runs tests expecting a red baseline, or when an unrelated passing command (such as `npm run build`) runs between an edit and the failing test.

## Goals

- Merge the debugging nudge directly into `scripts/three-strikes-gate.js` using the existing `three-strikes.json` ledger, `config/pr-discipline.json` opt-in (`threeStrikes`), and fail-open contract (`{}` on stdout).
- Hold the next edit tool call (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) after `maxFixAttempts` (default `2`) failed fix cycles on the same normalized command within `strikeWindowMinutes` (default `30`).
- Automatically release the hold once the agent states an explicit root-cause explanation in assistant output written after the hold began (via `transcript_path` byte-offset tail scan or changed `last_assistant_message`), when the held command passes, or when the window expires.
- Avoid false positives on TDD red-phase test creation, failed no-op edits (`PostToolUseFailure` on edit tools), passing intermediate commands (`npm run build`), and read-only probe commands (`grep`, `ls`, etc.).

## Non-Goals

- Judging semantic accuracy of the root-cause statement with an LLM or external API (this check is deterministic, local-only, and zero-spend).
- Blocking non-edit read/search tools (`Read`, `Grep`, `Glob`, `Bash`) while an edit hold is active, so the agent can still inspect code and logs to diagnose the failure.
- Changing `three-strikes` behavior for `Bash` commands (`maxStrikes: 3` remains unchanged).
- Auto-wiring `scripts/three-strikes-gate.js` inside `scripts/cloud-setup.js` or `.claude/settings.json`; `docs/guides/anti-babysitting-gates.md` is the sole hook-wiring guide for this gate.

## Technical Plan

### Configuration and Hook Contract

`scripts/three-strikes-gate.js` loads configuration through `reply-discipline-gates.js#loadConfig`, which looks for `<project>/config/pr-discipline.json` (or `THUMBGATE_PR_DISCIPLINE=1`):

```json
{
  "enabled": true,
  "threeStrikes": {
    "maxStrikes": 3,
    "strikeWindowMinutes": 30,
    "maxFixAttempts": 2
  }
}
```

- The gate is active when `cfg.enabled === true && cfg.threeStrikes?.enabled !== false`. Setting `maxFixAttempts` to `0` (or `false`) disables only the edit hold while keeping `maxStrikes` active.
- `BASH_TOOLS = new Set(['Bash', 'Shell', 'bash'])`; `EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])`.
- `PROBE_COMMANDS` remains the existing set of read-only shell utilities (`grep`, `rg`, `ls`, `cat`, `head`, `tail`, `test`, `[`, `[[`, `which`, `type`, `diff`, `cmp`, `pgrep`, `find`, `stat`, `true`, `false`, and `command -v`/`-V`).
- Existing helpers `normalizeCommand(command)` (strips leading `cd ... &&`, trailing `| tail`/`head`, `2>&1`, and `/dev/null` redirections), `failed(payload)` (true for `PostToolUseFailure`, non-empty `payload.error`, or non-zero `exit_code`/`exitCode`/`returnCode`/`code`; false when `interrupted: true`), and `errorSnippet(payload)` (last non-empty line of error/stderr/stdout, capped at 160 chars) are reused unchanged.
- **Hook CLI I/O (`main(mode)`)**: reads stdin JSON `{ session_id, tool_name, tool_input, tool_response, error, hook_event_name, transcript_path, last_assistant_message, cwd }`.
  - `mode === 'post'`: calls `recordResult(payload, options)` and writes `{}` to stdout.
  - `mode === 'pre'`: calls `evaluatePre(payload, options)`. When `{ deny: true, rule, reason }` is returned, writes `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }`; otherwise writes `{}`. Any internal error logs to stderr and writes `{}` (fail open).

### State Model in `three-strikes.json`

Per session (`ledger[sid]`, referred to below as `sessionState`):
- `pendingEdit`: `{ files: string[], hasNonTest: boolean, at: number } | undefined`
- `commands[key]`: `{ strikes: number, lastFailedAt: number, attempts: Array<{ at: string, error: string }>, fixAttempts?: number, lastFixFailedAt?: number }`
- `fixHold`: `{ command: string, attempts: number, heldAt: number, transcriptByteOffset: number, heldMessageHash: string, lastError: string } | undefined`

### Lifecycle Hooks

1. **Edit recorded (`recordResult` on `EDIT_TOOLS`)**:
   - If `failed(payload)` is true (e.g., `PostToolUseFailure` on a failed `Edit` where `old_string` was not found), return `null` without setting `pendingEdit`.
   - Extract `file_path` (or `path`, or `notebook_path` for `NotebookEdit`) from `tool_input`. Classify test files via `isTestFile(filePath)` matching `/(^|\/)(?:tests?|__tests__|specs?)\//i` or `/\.(?:test|spec)\.[cm]?[jt]sx?$/i`.
   - Set or merge `sessionState.pendingEdit`: append unique `filePath` if non-empty, and set `hasNonTest = Boolean(prev?.hasNonTest || !filePath || !isTestFile(filePath))`.

2. **Command recorded (`recordResult` on `BASH_TOOLS`)**:
   - Normalize `key = normalizeCommand(commandOf(payload))`. Ignore empty or probe commands (`!key || isProbe(key)`), leaving `sessionState.pendingEdit` intact so diagnostic reads between an edit and a test run do not erase the pending edit.
   - Compute window state before mutating streaks:
     - `existing = sessionState.commands[key]`
     - `fresh = !existing || now - Number(existing.lastFailedAt || 0) > cfg.strikeWindowMinutes * 60 * 1000`
     - `prevStrikes = fresh ? 0 : Number(existing.strikes || 0)`
     - `fixFresh = !existing || !existing.lastFixFailedAt || now - Number(existing.lastFixFailedAt) > cfg.strikeWindowMinutes * 60 * 1000`
     - `prevFixAttempts = fixFresh ? 0 : Number(existing.fixAttempts || 0)`
   - On **success** (`!failed(payload)`):
     - Delete `sessionState.commands[key]` if present.
     - Clear `sessionState.fixHold` if `sessionState.fixHold && sessionState.fixHold.command === key` (track `clearedFixHold = true`).
     - Clear `sessionState.pendingEdit` only when `(existing && !fresh)` (this command had a non-expired prior failure) or `clearedFixHold` is true. Passing unrelated or previously expired commands (such as `npm run build` before `npm test`) preserve `pendingEdit`.
   - On **failure** (`failed(payload)`):
     - Preserve non-expired `fixAttempts: prevFixAttempts` and `lastFixFailedAt: fixFresh ? undefined : existing.lastFixFailedAt` when updating `sessionState.commands[key]` with `strikes: prevStrikes + 1`, `lastFailedAt: now`, and `attempts`, so repeating a failing command without an intervening edit (or hitting the TDD baseline exemption) does not reset `fixAttempts`.
     - If `sessionState.pendingEdit` is present and `cfg.maxFixAttempts > 0`:
       - **TDD baseline guard**: because `prevStrikes` and `prevFixAttempts` already reflect window expiry (`0` when expired), if `prevFixAttempts === 0 && prevStrikes === 0 && !sessionState.pendingEdit.hasNonTest`, clear `sessionState.pendingEdit` without incrementing `fixAttempts`.
       - Otherwise, set `fixAttempts = prevFixAttempts + 1`, `lastFixFailedAt = now`, store both on `sessionState.commands[key]`, and delete `sessionState.pendingEdit`.
       - When `fixAttempts >= cfg.maxFixAttempts`, set `sessionState.fixHold = { command: key, attempts: fixAttempts, heldAt: now, transcriptByteOffset: transcriptSize(payload.transcript_path), heldMessageHash: sha256(assistantFallbackText(payload)), lastError: errorSnippet(payload) }`.

3. **Edit pre-check (`evaluatePre` on `EDIT_TOOLS`)**:
   - If `cfg.maxFixAttempts <= 0`, return `{ deny: false }`.
   - Read `sessionState = readLedger(file)[sid]`. If `!sessionState || !sessionState.fixHold`, return `{ deny: false }`.
   - If `now - Number(sessionState.fixHold.heldAt || 0) > cfg.strikeWindowMinutes * 60 * 1000`, delete `sessionState.fixHold`, write the ledger, and return `{ deny: false }`.
   - Extract post-hold assistant text (`assistantTextSince(payload, sessionState.fixHold)`):
     - When `payload.transcript_path` exists: `fs.statSync` gets `size`. If `size < (hold.transcriptByteOffset || 0)` (transcript rotated or truncated), set `offset = Math.max(0, size - 524288)`; otherwise `offset = hold.transcriptByteOffset || 0`. Scan forward from `offset` in bounded 64 KiB chunks (up to 512 KiB total, closing `fd` inside `try ... finally` and skipping any partial boundary line) and parse each JSONL record (`{ type: 'assistant', message: { content: [{ type: 'text', text }] } }`), collecting `text` blocks and stopping early once `hasRootCauseStatement` matches.
     - When `payload.transcript_path` is absent: inspect `payload.last_assistant_message` or `payload.assistant_text` ONLY if its SHA-256 differs from `hold.heldMessageHash` (preventing pre-hold text from falsely releasing the hold).
   - Strip fenced code blocks and double/curly quoted echoes (`stripQuotedAndCode`, preserving inline backticked identifiers by unwrapping backticks instead of erasing symbol names) from the extracted text, then run `hasRootCauseStatement(cleaned)`: matches `/\b(?:root\s+cause|(?:actual|underlying)\s+cause|why\s+(?:it|this|the\s+\w+)\s+failed)\b\s*(?:is|was|:|-|—)\s*([^\n]{15,})/i` where the captured tail contains at least 15 non-whitespace characters and at least 3 words.
   - If matched: delete `sessionState.fixHold`, reset `fixAttempts = 0` on `sessionState.commands[hold.command]` if present, write the ledger, and return `{ deny: false }`.
   - Otherwise: return `{ deny: true, rule: 'debugging-nudge', reason: 'ThumbGate debugging nudge: ' + hold.attempts + ' fix attempts failed for "' + hold.command.slice(0, 120) + '"' + (hold.lastError ? ' (' + hold.lastError + ')' : '') + '. Hold the next edit until you state the root cause (for example, Root cause: <what actually caused the failure and why earlier edits missed it>).' }` (note: the example omits quotes around `Root cause:` and `stripQuotedAndCode` prevents quoting a prompt string from matching).

## Alternatives Considered

### Alternative A: Create a standalone `scripts/debugging-nudge-gate.js`

- **Pros**: Separates shell-strike logic from edit-hold logic into two independent modules.
- **Cons**: Duplicates `loadConfig`, `ledgerPath`, `readLedger`/`writeLedger`, window expiry, and requires operators to install and maintain a second hook script across `PreToolUse` and `PostToolUse` configs even though both gates track failures in the same session.
- **Reason for Rejection**: Technical consolidation — merging into `scripts/three-strikes-gate.js` reuses one session ledger (`three-strikes.json`), one config block (`threeStrikes` in `config/pr-discipline.json`), and one hook entry while matching the [TG-18 task board requirement](https://docs.google.com/document/d/1qmjgbZtzmSGDORRJWlbblvYVkfoYb7I5jNFdYnA1YjQ).

### Alternative B: Require an explicit CLI unblock command instead of reading assistant text

- **Pros**: Zero text parsing needed.
- **Cons**: Forces extra shell calls and breaks the natural debugging flow where stating the diagnosis in the reply immediately permits the next edit.
- **Reason for Rejection**: Technical ergonomics — `scripts/reply-discipline-gates.js` and `scripts/hook-stop-anti-claim.js` already establish the `transcript_path` JSONL inspection pattern in this repository.

## Risks & Mitigations

- **Large transcript latency**: Reading a multi-megabyte JSONL file on every `Edit` `PreToolUse` would exceed the `<5ms` hook latency budget. **Mitigation**: Store `transcriptByteOffset = fs.statSync(path).size` when `fixHold` is set and scan forward in bounded 64 KiB chunks (up to 512 KiB max, resetting to `Math.max(0, size - 524288)` if truncated, closing the file descriptor in `finally`) so post-diagnosis inspection reads do not hide the diagnosis and large transcripts stay bounded.
- **Missing `transcript_path` deadlock or stale fallback**: A harness omitting `transcript_path` could deadlock edits for `strikeWindowMinutes` if it also omits `last_assistant_message`, or false-release if stale text is trusted. **Mitigation**: Hash `last_assistant_message` at `heldAt` (`heldMessageHash`) so only a *changed* post-hold message qualifies; expired holds auto-clear after `strikeWindowMinutes` (`30` min), and `maxFixAttempts: 0` in `config/pr-discipline.json` disables only the edit hold if a harness lacks transcript support.
- **Concurrent tool calls on `three-strikes.json`**: Expanding to `EDIT_TOOLS` increases parallel `PostToolUse` / `PreToolUse` invocations in a single turn. **Mitigation**: `writeLedger` writes to a PID-suffixed temp file and atomically renames over `three-strikes.json`, preventing JSON corruption. Last-writer-wins across simultaneous edits in the same millisecond is an accepted trade-off (the gate fails open and at worst under-counts one parallel edit).
- **Heuristic bypass / tautology**: Deterministic regex matching cannot verify causal truth semantically. **Mitigation**: Require >= 15 non-whitespace chars and >= 3 words after the causal marker, and strip fenced blocks and quoted echoes (`stripQuotedAndCode`) while preserving inline backticked identifiers so echoing the denial message does not self-release while real technical diagnoses with backticks succeed.

## Non-Functional Requirements

- **Latency**: Local synchronous file/tail reads only (`<5ms` per hook invocation), zero network calls, zero spend.
- **Fail-open**: Any malformed JSONL line, missing transcript, or internal error fails open (`{}`), preserving the existing contract of `scripts/three-strikes-gate.js`.

## Files

- `scripts/three-strikes-gate.js` (Modify: add `EDIT_TOOLS`, `maxFixAttempts: 2`, `isTestFile`, `pendingEdit` / `fixHold` ledger tracking, byte-offset `assistantTextSince`, `hasRootCauseStatement`, and edit-hold logic in `evaluatePre` / `recordResult`)
- `tests/three-strikes-gate.test.js` (Modify: add unit and `main()` hook tests for 2-failed-fix hold, root-cause release via `transcript_path` and changed `last_assistant_message`, stale/quoted message rejection, TDD test-only baseline exemption, passing intermediate build preservation, failed edit ignore, probe preservation, window expiry, and passing-command clear)
- `docs/guides/anti-babysitting-gates.md` (Modify: document the debugging nudge row, `maxFixAttempts` config option, and `Bash|Edit|Write|MultiEdit|NotebookEdit` hook matcher)
- `.changeset/tg-18-debugging-nudge.md` (Create: patch changeset for `thumbgate`)

## Detailed Implementation Plan

1. Update `scripts/three-strikes-gate.js`: add `EDIT_TOOLS`, `maxFixAttempts: 2` in `DEFAULTS`, `isTestFile`, `editedFilePath`, `transcriptSize`, `assistantTextSince`, `stripQuotedAndCode`, `hasRootCauseStatement`, and `sha256`.
2. Update `recordResult` in `scripts/three-strikes-gate.js` to track `pendingEdit` on successful `EDIT_TOOLS` calls (ignoring failed edits), preserve `pendingEdit` across `isProbe` and unrelated passing commands, clear `fixHold` on matching command success, and set `fixHold` after `maxFixAttempts` failed fixes.
3. Update `evaluatePre` in `scripts/three-strikes-gate.js` to check `EDIT_TOOLS` against `sessionState.fixHold`, expire stale holds, release holds when `hasRootCauseStatement` matches post-hold assistant text (persisting the cleared state), and deny with `rule: 'debugging-nudge'` otherwise.
4. Add unit and `main()` tests in `tests/three-strikes-gate.test.js` and run `node --test tests/three-strikes-gate.test.js` and `node --test tests/reply-discipline-gates.test.js tests/pr-discipline-gates.test.js`.
5. Update `docs/guides/anti-babysitting-gates.md` and create `.changeset/tg-18-debugging-nudge.md`.

<!-- design-review
verdict: GO
doc_sha256: c53623155b54478c8006c8a99758401f2e0e2c2a1b65900f5af14eca021e8c2a
author_run: antigravity-29a0ef41-395e-4070-bd48-ff44a79dc2ee
stamped_at: 2026-12-19T12:06:57Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-19-tg-18-debugging-nudge/comprehension.md
report_sha256 comprehension: 1d45298396fb7343d61157ae438baabf2490e9700e816cc9f65ecc6b01fce0ee
review adversarial: docs/designs/reviews/2026-12-19-tg-18-debugging-nudge/adversarial.md
report_sha256 adversarial: 4d59247bef6ba7e8256ab7f413650e20f62d137de4f45d53837e02179272438e
review readiness: docs/designs/reviews/2026-12-19-tg-18-debugging-nudge/readiness.md
report_sha256 readiness: 3a79728cdfa032a04a2d3f83af95e52f776945165a906ac42288aaa8d2c397fd
-->
