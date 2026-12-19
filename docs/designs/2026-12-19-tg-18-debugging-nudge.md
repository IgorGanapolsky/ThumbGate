# Debugging nudge after two failed fixes (TG-18)

* **Author:** Antigravity (Elephant)
* **Status:** Proposed
* **Date:** 2026-12-19
* **Brief:** [concepts_brief.md](reviews/2026-12-19-tg-18-debugging-nudge/concepts_brief.md)

## Overview

`scripts/three-strikes-gate.js` already blocks a 4th identical failing Bash command within 30 minutes (`maxStrikes: 3`). However, agents stuck in a guess-fix loop often alternate between editing a file and running tests (`Edit` -> `Bash` fail -> `Edit` -> `Bash` fail -> `Edit`), never hitting 3 consecutive identical Bash runs before making another speculative edit. This design merges Superpowers idea 8 (`TG-18`) into `scripts/three-strikes-gate.js`: after 2 failed fix attempts on the same failing command, hold the next edit until the agent states the root cause.

## Problem

1. Guess-fix loops waste turns and risk compounding regressions because `three-strikes-gate.js` only inspects `Bash` calls and never blocks `Edit`/`Write`/`MultiEdit`/`NotebookEdit`.
2. Adding a separate gate script and ledger would duplicate stdin parsing, session ledger persistence, window expiry, and hook wiring.
3. A naive edit counter would false-positive on normal TDD red-green cycles where an agent writes a new test file first and runs tests expecting a red baseline.

## Goals

- Merge the debugging nudge directly into `scripts/three-strikes-gate.js` using the existing `three-strikes.json` ledger, `config/pr-discipline.json` opt-in (`threeStrikes`), and fail-open contract.
- Hold the next edit tool call (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) after `maxFixAttempts` (default `2`) failed fix cycles on the same normalized command within `strikeWindowMinutes` (default `30`).
- Automatically release the hold once the agent states an explicit root-cause explanation in assistant output after the hold began (via `transcript_path` or `last_assistant_message`), or when the held command passes or the window expires.
- Avoid false positives on TDD red-phase test creation and on read-only probe commands (`grep`, `ls`, etc.) run between an edit and a test check.

## Non-Goals

- Judging semantic accuracy of the root-cause statement with an LLM or external API (this check is deterministic, local-only, and zero-spend).
- Blocking non-edit read/search tools (`Read`, `Grep`, `Glob`, `Bash`) while an edit hold is active, so the agent can still inspect code and logs to diagnose the failure.
- Changing `three-strikes` behavior for `Bash` commands (`maxStrikes: 3` remains unchanged).

## Technical Plan

### State Model in `three-strikes.json`

Extend `DEFAULTS` in `scripts/three-strikes-gate.js` to `{ maxStrikes: 3, strikeWindowMinutes: 30, maxFixAttempts: 2 }`, and define `EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])`.

Per session (`ledger[sid]`):
- `pendingEdit`: `{ files: string[], hasNonTest: boolean, at: number } | undefined`
- `commands[key]`: `{ strikes, lastFailedAt, attempts, fixAttempts?, lastFixFailedAt? }`
- `fixHold`: `{ command: string, attempts: number, heldAt: number, transcriptLines: number, lastError: string } | undefined`

### Lifecycle Hooks

1. **Edit recorded (`PostToolUse` on `EDIT_TOOLS`)**:
   - Extract `file_path` (or `path`) from `tool_input`.
   - Classify test files via `isTestFile(filePath)` matching `/(^|\/)(?:tests?|__tests__|specs?)\//i` or `/\.(?:test|spec)\.[cm]?[jt]sx?$/i`.
   - Set or merge `entry.pendingEdit` (`hasNonTest` becomes `true` if any edited file is non-test, or if no file path was provided).
2. **Command recorded (`PostToolUse` / `PostToolUseFailure` on `BASH_TOOLS`)**:
   - Ignore empty or probe commands (`isProbe(key)`), leaving `entry.pendingEdit` intact so diagnostic reads between an edit and a test run do not erase the pending edit.
   - On **success** (`!failed(payload)`): clear `entry.commands[key]`, clear `entry.pendingEdit`, and if `entry.fixHold && entry.fixHold.command === key`, clear `entry.fixHold`.
   - On **failure** (`failed(payload)`):
     - Run existing `three-strikes` update (`strikes`, `lastFailedAt`, `attempts`).
     - If `entry.pendingEdit` is present and `cfg.maxFixAttempts > 0`:
       - TDD baseline guard: if `prevFixAttempts === 0 && prevStrikes === 0 && !entry.pendingEdit.hasNonTest`, clear `entry.pendingEdit` without incrementing `fixAttempts`.
       - Otherwise, reset `fixAttempts` if `lastFixFailedAt` is older than `strikeWindowMinutes`, increment `fixAttempts`, update `lastFixFailedAt`, and clear `entry.pendingEdit`.
       - When `fixAttempts >= cfg.maxFixAttempts`, set `entry.fixHold = { command: key, attempts: fixAttempts, heldAt: now, transcriptLines: countTranscriptLines(payload.transcript_path), lastError: errorSnippet(payload) }`.
3. **Edit pre-check (`PreToolUse` on `EDIT_TOOLS`)**:
   - If `!entry.fixHold` or `cfg.maxFixAttempts <= 0`, return `{ deny: false }`.
   - If `now - entry.fixHold.heldAt > cfg.strikeWindowMinutes * 60 * 1000`, delete `entry.fixHold`, persist the ledger, and return `{ deny: false }`.
   - Read assistant text written after the hold started (`assistantTextSince(payload, entry.fixHold)`):
     - When `payload.transcript_path` exists, scan JSONL lines from index `entry.fixHold.transcriptLines` onward for `entry.type === 'assistant'` text blocks.
     - When `payload.transcript_path` is absent, check `payload.last_assistant_message` or `payload.assistant_text` if provided.
   - Test `hasRootCauseStatement(text)` for an explicit causal marker (`root cause`, `actual cause`, `underlying cause`, `why it/this/<noun> failed`) followed by `is`/`was`/`:`/`-`/`—` and at least 15 non-whitespace characters and 3 words of explanation.
   - If matched, delete `entry.fixHold`, reset `entry.commands[entry.fixHold.command].fixAttempts = 0` (when present), persist the ledger, and return `{ deny: false }`.
   - Otherwise, return `{ deny: true, rule: 'debugging-nudge', reason: ... }` citing the held command, attempt count, last error snippet, and an example `"Root cause: ..."` format.

## Alternatives Considered

### Alternative A: Create a standalone `scripts/debugging-nudge-gate.js`

- **Pros**: Separates bash-strike logic from edit-hold logic into two files.
- **Cons**: Duplicates `loadConfig`, `ledgerPath`, `readLedger`/`writeLedger`, window expiry, and requires wiring a second hook script into every setup doc and template.
- **Reason for Rejection**: Rejected by author; the TG-18 task explicitly directs merging with the existing three-strikes work.

### Alternative B: Require an explicit CLI unblock command instead of reading assistant text

- **Pros**: Zero text parsing needed.
- **Cons**: Forces extra Bash tool calls and breaks the natural debugging flow where stating the root cause in the reply immediately permits the next edit.
- **Reason for Rejection**: Rejected by author; `scripts/reply-discipline-gates.js` and `scripts/hook-stop-anti-claim.js` already use `transcript_path` cleanly and deterministically.

## Non-Functional Requirements

- **Latency**: Local synchronous JSON/JSONL reads only; sub-5ms per hook invocation, zero network calls, zero spend.
- **Fail-open**: Any malformed JSONL line, missing transcript, or internal error fails open (`{}`), preserving the existing contract of `scripts/three-strikes-gate.js`.

## Files

- `scripts/three-strikes-gate.js` (Modify: add `EDIT_TOOLS`, `maxFixAttempts`, `pendingEdit` / `fixHold` ledger tracking, `hasRootCauseStatement`, and edit-hold evaluation in `evaluatePre` / `recordResult`)
- `tests/three-strikes-gate.test.js` (Modify: add unit and `main()` hook tests for 2-failed-fix hold, root-cause release, TDD test-only baseline exemption, probe preservation, window expiry, and passing-command clear)
- `docs/guides/anti-babysitting-gates.md` (Modify: document the debugging nudge behavior, `maxFixAttempts` config option, and `Bash|Edit|Write|MultiEdit|NotebookEdit` hook matcher)
- `.changeset/tg-18-debugging-nudge.md` (Create: patch changeset for `thumbgate`)

## Detailed Implementation Plan

1. Add `EDIT_TOOLS`, `maxFixAttempts: 2` in `DEFAULTS`, `isTestFile`, `editedFilePath`, `countTranscriptLines`, `assistantTextSince`, and `hasRootCauseStatement` to `scripts/three-strikes-gate.js`.
2. Update `recordResult` to record `pendingEdit` on `EDIT_TOOLS`, preserve `pendingEdit` across `isProbe` commands, clear `fixHold` on matching command success, and set `fixHold` after `maxFixAttempts` failed fixes on a failing command.
3. Update `evaluatePre` to check `EDIT_TOOLS` against `entry.fixHold`, expire stale holds, release holds when `hasRootCauseStatement` matches post-hold assistant text (persisting the cleared state), and deny with `rule: 'debugging-nudge'` otherwise.
4. Add comprehensive tests in `tests/three-strikes-gate.test.js` and run `node --test tests/three-strikes-gate.test.js` plus `npm run test:hook-stop-anti-claim`.
5. Update `docs/guides/anti-babysitting-gates.md` and add `.changeset/tg-18-debugging-nudge.md`.
