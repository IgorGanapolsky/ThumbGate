# Restoring Staged Diff Stream Size Cap Without Shell Invocation

*   **Author:** ThumbGate Engineering (PR #7154)
*   **Status:** In Review
*   **Date:** 2026-12-29

## Overview

`scripts/staged-secret-gate.js` implements ThumbGate's synchronous `PreToolUse` Bash commit scanner (`scanStagedForCommit` -> `diffArgsFor` -> `scanDiffArgs`): before a `git commit` executes, it parses repository paths (`git -C` / `cd`) and commit pathspecs from the Bash command text, streams `git diff` into a temporary file descriptor `fd` (opened via `fs.mkdtempSync` + `fs.openSync` inside `scanDiffArgs`), scans that temp file in `256 KB` (`CHUNK_SIZE`) slices against `SECRET_PATTERNS`, and fails closed with `staged_scan_incomplete` (`incompleteReason`) if `git` errors, times out, or exceeds `maxStreamBytes` (default `MAX_STREAM_BYTES = 256 * 1024 * 1024`, i.e., 256 MiB). Each call runs under a `PER_CALL_MS = 10000` (10 s) child timeout and an aggregate `scanBudgetMs()` deadline (default `DEFAULT_SCAN_BUDGET_MS = 20000` ms, configurable via `THUMBGATE_COMMIT_SCAN_MS` clamped to `[1000, MAX_SCAN_BUDGET_MS = 50000]` ms).

This design preserves that streaming byte cap mid-write without reintroducing the `sh -c` wrapper removed on `main`.

## The Problem

1. **Prior `sh -c` wrapper and CodeQL alerts:** Before PR #7162, non-Windows `scanDiffArgs` enforced `maxStreamBytes` via `sh -c 'ulimit -S -f ...; ... exec "$@"'` with `POSIXLY_CORRECT=1`. Because commit pathspecs parsed from shell commands flowed into that `sh -c` argv and environment, CodeQL flagged open alerts `#725` (`js/shell-command-injection-from-environment`) and `#726` (`js/command-line-injection`) on `IgorGanapolsky/ThumbGate`.
2. **Regression on current `main` (`e0febd42c`):** Merging PR #7162 (`fix(gates): remove sh -c from staged secret scan`) switched non-Windows `scanDiffArgs` directly to `spawn('git', [...SCAN_CONFIG, ...args], spawnOpts)` without a replacement mid-write limiter. Consequently, current `main` at `e0febd42c` only checks `fs.fstatSync(fd).size > maxStreamBytes` *after* `git` exits, allowing an oversized staged diff (for example, a 42.5 MB staged file against a 1 MB test cap, measured on `main` `e0febd42c`) to write the full diff to temp storage until `git` finishes or the 10 s `PER_CALL_MS` timeout fires.

## Goals

*   Keep `sh -c` and `POSIXLY_CORRECT=1` absent from `scripts/staged-secret-gate.js` so CodeQL `#725` and `#726` stay resolved on PR #7154 (`fix/staged-scan-data-uri-window`) and on `main` once merged.
*   Stop `git` mid-write (`SIGKILL` + helper exit `153`, matching `128 + 25` for legacy `SIGXFSZ`) on non-Windows platforms as soon as streamed stdout bytes exceed `maxStreamBytes`, matching `scanDiffArgs`'s existing `diff output is over ...` incomplete-scan error.
*   Keep existing gate decisions, commit parsing, `MAX_STREAM_BYTES` (`256 MiB`), `PER_CALL_MS` (`10 s`), `scanBudgetMs` (`20 s` default, `50 s` max), and fake-`spawn` test injection behavior unchanged.

## Non-Goals

*   Enforcing streaming pipe termination inside a helper subprocess on Windows (`win32`). Windows lacks interceptable `SIGTERM` cleanup before `TerminateProcess`, so Windows keeps direct `spawn('git', ..., spawnOpts)` followed by the post-exit `fs.fstatSync(fd).size` check.
*   Rewriting secret regexes, `SCAN_CONFIG` (`['-c', 'core.fsmonitor=false']`), or adding runtime `cap` validation or subprocess error-prefix IPC outside this PR's minimal diff (tracked under `## Accepted trade-offs`).

## Proposed Plan

In `scripts/staged-secret-gate.js`, keep `scanDiffArgs(..., { spawn = spawnSync, ... })`'s injectable `spawn` parameter (which defaults to Node's synchronous `child_process.spawnSync`, while importing asynchronous `spawn` alongside `spawnSync` for the helper). When running on non-Windows with the real synchronous spawner (`spawn === spawnSync && process.platform !== 'win32'`), invoke Node (`process.execPath`) running `scripts/staged-secret-gate.js` with `CAPPED_GIT_FLAG` (`'--capped-git'`) instead of calling `git` unthrottled:

1. **Parent (`scanDiffArgs`):**
   - `spawnOpts` is built from `cwd: dir`, `stdio: ['ignore', fd, 'pipe']` (pointing helper stdout straight at the unlinked temp file `fd` created by `scanDiffArgs` and closed in its `finally` block), `encoding: 'utf8'`, `maxBuffer: STDERR_MAX_BUFFER` (`1 MiB`), and `timeout: Math.min(spawnRemaining, PER_CALL_MS)`.
   - Construct `capEnv` from `spawnEnv` (`{ ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LC_MESSAGES: 'C', LANGUAGE: 'C' }`) with `NODE_OPTIONS` and `POSIXLY_CORRECT` stripped so ambient Node preload/eval flags or POSIX shell overrides cannot alter the helper subprocess or reintroduce env-injection surfaces.
   - Invoke `spawn(process.execPath, [__filename, CAPPED_GIT_FLAG, String(maxStreamBytes), ...SCAN_CONFIG, ...args], { ...spawnOpts, env: capEnv })`, where `SCAN_CONFIG = ['-c', 'core.fsmonitor=false']` and `args` is the git subcommand argv built by `diffArgsFor`.
2. **Child helper (`runCappedGit(cap, args)`):**
   - When `require.main === module && process.argv[2] === CAPPED_GIT_FLAG`, call `runCappedGit(Number(process.argv[3]), process.argv.slice(4))`.
   - Spawn `'git'` asynchronously via `child_process.spawn('git', args, { stdio: ['ignore', 'pipe', 'inherit'] })` (`shell: false`, default), keeping helper stderr wired directly to parent stderr pipe and helper stdout (`fd 1`) as the temp file.
   - Register `process.on('SIGTERM', () => stop(1))` so parent timeout (`PER_CALL_MS` / `spawnRemaining`) `SIGKILL`s `git` before exiting.
   - On each `child.stdout` `'data'` chunk: add `chunk.length` to `written`; if `written > cap`, kill `git` (`SIGKILL`) and `process.exit(153)`; otherwise write synchronously via `fs.writeFileSync(1, chunk)` to `fd`.
   - On write failure or `child` `'error'`, log a concise message to `process.stderr` and exit `1`. On `'close'`, if `signal` is set, re-raise via `process.kill(process.pid, signal)`, else set `process.exitCode = code`.
3. **Parent handling (`scanDiffArgs`):**
   - `if (res.signal === 'SIGXFSZ' || res.status === 153)` pushes ``diff output is over ${formatSizeCap(maxStreamBytes)}`` to `causes` (failing closed as `staged_scan_incomplete`), identical to legacy `ulimit` overflow behavior.

## Detailed Implementation Plan

1. Update `scripts/staged-secret-gate.js` imports to `const { spawn, spawnSync } = require('node:child_process');` and define `const CAPPED_GIT_FLAG = '--capped-git';`.
2. In `scanDiffArgs`, replace the unthrottled `spawn('git', ...)` call on non-Windows when `spawn === spawnSync && process.platform !== 'win32'` with the `process.execPath` `--capped-git` invocation using `capEnv` (`NODE_OPTIONS` and `POSIXLY_CORRECT` omitted), keeping direct `spawn('git', [...SCAN_CONFIG, ...args], spawnOpts)` on Windows or injected fake-`spawn` test doubles.
3. Add `runCappedGit(cap, args)` and the `CAPPED_GIT_FLAG` CLI entry guard in `scripts/staged-secret-gate.js`.
4. Add a behavioral regression test in `tests/staged-scan-worktree.test.js` (`skip: process.platform === 'win32'`) verifying:
   - With a shadow `sh` placed first on `PATH` and hostile pathspecs (`$(touch ...)`, `;touch ...`), no shell executes and embedded fake secrets are still detected.
   - Wrapping `fs.fstatSync` during `scanDiffArgs(..., { maxStreamBytes: 1024 })` confirms the temp file size never exceeds `1024` bytes mid-write and returns `diff output is over 1 KB`.
5. Keep `.changeset/staged-scan-data-uri-window.md` (existing PR #7154 patch release note recording the size-cap restoration) and add this design doc plus the three required Elephant-Goldfish review reports under `docs/designs/reviews/2026-12-29-staged-scan-size-cap/` (`comprehension.md`, `adversarial.md`, `readiness.md`) to satisfy `design-review-gate.js`.

## Alternatives Considered

### Alternative A: Direct `spawn('git', ...)` + Post-Exit `fstatSync` Only (Merged in #7162 on `main`)
*   **Pros:** Zero Node helper overhead (~30 ms faster per streamed diff), minimal diff.
*   **Cons:** Allows `git diff` to write an entire multi-megabyte/gigabyte staged diff to temp storage up to the 10 s `PER_CALL_MS` timeout before post-exit `fs.fstatSync(fd).size` detects the overflow (verified on `main` `e0febd42c` where a 1 MB cap test wrote 45,000,125 bytes before stopping).
*   **Reason for Rejection:** Breaks pre-exit disk-fill protection that the new `tests/staged-scan-worktree.test.js` test asserts.

### Alternative B: Parent `spawn` + Streaming Pipe in Main Hook Process
*   **Pros:** Avoids one extra Node invocation per streamed scan.
*   **Cons:** `scanStagedForCommit` and PreToolUse hook execution are synchronous (`spawnSync`); refactoring the hook chain to async or introducing a C/native binary wrapper adds cross-module churn and build complexity.
*   **Reason for Rejection:** The Node child helper stays self-contained inside `scripts/staged-secret-gate.js` with zero native build steps.

## Critical User Journeys & Failure Modes

*   **Normal commit under `maxStreamBytes`:** `runCappedGit` streams all chunks into `fd`, `git` exits `0`, temp file size `<= maxStreamBytes`, and `scanDiffArgs` scans `fd` in 256 KB slices as before.
*   **Oversized staged diff:** `runCappedGit` sees `written > cap` on the first crossing chunk, `SIGKILL`s `git`, exits `153`, and `scanDiffArgs` reports `staged_scan_incomplete` (`diff output is over ...`), blocking the unverified commit.
*   **Timeout (`PER_CALL_MS`) mid-stream:** `spawnSync` sends `SIGTERM` to Node helper; `process.on('SIGTERM')` `SIGKILL`s `git` and exits `1`, leaving no orphan `git` process.
*   **Hostile commit pathspecs (`$(...)`, `;...`):** Passed solely as argv elements to `child_process.spawn('git', args)` with `shell: false`; never evaluated by `sh`.

## Accepted trade-offs

The `egm-design` critic review flagged four Major edge cases in the PR #7154 helper implementation (`204410eb791c`), which this PR intentionally accepts without expanding scope beyond the emergency `#725`/`#726` + disk-cap fix:

1. **Non-finite or negative `maxStreamBytes` (`cap`) validation:** Internally `scanDiffArgs` only receives positive finite caps (`256 MiB` default or positive test caps like `1024`), so explicit `!Number.isFinite(cap) || cap < 0` guards are deferred to a small follow-up rather than widening this diff.
2. **Helper `ENOENT` / `EACCES` spawn error parity when `isRepo === false`:** `runCappedGit` exits `1` if `git` fails to start, which line 707 can ignore when `isRepo === false` (unlike direct `res.error`); in real `scanStagedForCommit` calls against a repo `isRepo` is truthy or `git` is already resolved on `PATH`.
3. **`SIGTERM` listener vs `child` signal forwarding:** If `git` itself dies externally from `SIGTERM`, `process.kill(process.pid, 'SIGTERM')` triggers the helper's `SIGTERM` handler and exits `1` instead of `res.signal = 'SIGTERM'`. Acceptable while the only expected `SIGTERM` comes from the parent timeout; removing the listener before `process.kill` can be done in follow-up hardening.
4. **Windows fallback, `EAGAIN` on pipes, `EIO` stderr matching, and `spawn === spawnSync` testability:** Windows retains direct `git` + post-exit `fstatSync` (documented in Non-Goals). `fd` is always a regular unlinked temp file opened by `scanDiffArgs` (never a non-blocking pipe subject to `EAGAIN`), and gating on `spawn === spawnSync` preserves existing injected-spawner unit tests cleanly.

## Files

*   `scripts/staged-secret-gate.js`
*   `tests/staged-scan-worktree.test.js`
*   `.changeset/staged-scan-data-uri-window.md`
*   `docs/designs/2026-12-29-staged-scan-size-cap.md`
*   `docs/designs/reviews/2026-12-29-staged-scan-size-cap/comprehension.md`
*   `docs/designs/reviews/2026-12-29-staged-scan-size-cap/adversarial.md`
*   `docs/designs/reviews/2026-12-29-staged-scan-size-cap/readiness.md`
