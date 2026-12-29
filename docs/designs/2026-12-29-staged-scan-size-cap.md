# Restoring Staged Diff Stream Size Cap Without Shell Invocation

*   **Author:** ThumbGate Engineering (PR #7154)
*   **Status:** In Review
*   **Date:** 2026-12-29

## Overview

Fix CodeQL `js/command-line-injection` (#726) and `js/shell-command-injection-from-environment` (#725) in `scripts/staged-secret-gate.js` while preserving the streaming byte cap (`maxStreamBytes`) enforced while `git` writes the diff to the temporary file descriptor.

## The Problem

1. Running `git` inside `sh -c 'ulimit -S -f ...; ... exec "$@"'` with `POSIXLY_CORRECT=1` triggers CodeQL #725 and #726 because user-parsed commit pathspecs flow into a shell wrapper and modified environment.
2. Dropping the `sh -c` wrapper and invoking `git` directly via `spawn('git', ...)` without an active byte limit (as merged in #7162 on `main` at `e0febd42c`) removes pre-exit enforcement: `git` writes the full diff before `fs.fstatSync(fd).size > maxStreamBytes` checks it after exit, letting a large staged diff fill temp disk until the 10 s `PER_CALL_MS` timeout fires.

## Goals

*   Eliminate `sh -c` and `POSIXLY_CORRECT` completely so CodeQL #725 and #726 clear with zero shell execution.
*   Stop `git` mid-write (`SIGKILL` + exit `153`) as soon as streamed stdout bytes exceed `maxStreamBytes`, matching legacy `SIGXFSZ` / `status === 153` error reporting in `scanDiffArgs`.
*   Keep gate decisions, commit parsing, and `maxStreamBytes` defaults unchanged across Unix and Windows.

## Non-Goals

*   Enforcing streaming child-process pipe throttling on Windows (keeps existing `spawn('git', ..., spawnOpts)` fallback followed by post-exit `fstatSync` check).
*   Modifying regexes, secret patterns, or scan time budgets (`scanBudgetMs`, `PER_CALL_MS`).

## Proposed Plan

On non-Windows platforms when using the real synchronous `spawnSync` spawner in `scanDiffArgs`, invoke Node itself (`process.execPath`) running `scripts/staged-secret-gate.js` with internal flag `CAPPED_GIT_FLAG` (`--capped-git`) and `String(maxStreamBytes)` instead of `sh -c`:

1. **Parent (`scanDiffArgs`, `scripts/staged-secret-gate.js`):** Strip `NODE_OPTIONS` and `POSIXLY_CORRECT` from the helper environment (`capEnv`) and invoke `spawn(process.execPath, [__filename, CAPPED_GIT_FLAG, String(maxStreamBytes), ...SCAN_CONFIG, ...args], { ...spawnOpts, env: capEnv })`, preserving `stdio: ['ignore', fd, 'pipe']` and the existing timeout.
2. **Child helper (`runCappedGit(cap, args)`, `scripts/staged-secret-gate.js`):** Spawn `'git'` directly with `stdio: ['ignore', 'pipe', 'inherit']` (no shell). Accumulate `written += chunk.length` on `child.stdout` `'data'` events:
   - If `written > cap`, `child.kill('SIGKILL')` and `process.exit(153)`.
   - Otherwise `fs.writeFileSync(1, chunk)` synchronously to the inherited temp file descriptor `fd`.
   - Forward `SIGTERM` (parent timeout) to `child.kill('SIGKILL')` so `git` never leaks after parent timeout.
   - Propagate `child` exit code or signal on `'close'`, and report `'error'` / write failure cleanly with exit `1`.
3. **Parent handling (`scanDiffArgs`):** Treat `res.status === 153` identically to `res.signal === 'SIGXFSZ'`, appending ``diff output is over ${formatSizeCap(maxStreamBytes)}``.

## Detailed Implementation Plan

1. Add `spawn` alongside `spawnSync` from `node:child_process` and `const CAPPED_GIT_FLAG = '--capped-git'` in `scripts/staged-secret-gate.js`.
2. In `scanDiffArgs` (`scripts/staged-secret-gate.js:681-686`), gate the helper branch on `spawn === spawnSync && process.platform !== 'win32'` so unit tests injecting a fake `spawn` keep working without subprocess indirection.
3. Strip `NODE_OPTIONS` and `POSIXLY_CORRECT` in `capEnv` before launching `process.execPath`.
4. Implement `runCappedGit(cap, args)` (`scripts/staged-secret-gate.js:849-861`) and wire `if (require.main === module && process.argv[2] === CAPPED_GIT_FLAG) runCappedGit(Number(process.argv[3]), process.argv.slice(4));`.
5. Add regression test in `tests/staged-scan-worktree.test.js` (`285-313`) verifying:
   - A rogue `sh` placed first on `PATH` never executes (`marker` file stays absent) even with hostile pathspecs (`$(touch ...)`, `;touch ...`).
   - `fstatSync(fd).size` never exceeds `maxStreamBytes` (`1024`) while scanning a multi-KB staged file, and `scanDiffArgs` reports `diff output is over 1 KB`.

## Alternatives Considered

### Alternative A: Direct `spawn('git', ...)` + Post-Exit `fstatSync` Only (As Merged in #7162)
*   **Pros:** Simplest diff (~6 lines), zero Node wrapper overhead (~30 ms saved per streamed scan).
*   **Cons:** Allows `git diff` to write gigabytes or full oversized staged diffs to temp disk up to the 10 s timeout before post-exit `fstatSync` runs.
*   **Reason for Rejection:** Regresses mid-write disk protection verified by the regression test on `main` `e0febd42c`.

### Alternative B: Parent `spawn` + Streaming Pipe in Main Hook Process
*   **Pros:** Avoids one extra Node invocation.
*   **Cons:** `scanStagedForCommit` and PreToolUse hook execution are synchronous (`spawnSync`); converting the hook entrypoint to async or building a C/native wrapper adds cross-file churn and build complexity.
*   **Reason for Rejection:** Node child wrapper stays self-contained in `scripts/staged-secret-gate.js` with zero build artifacts or async cascade.

## Critical User Journeys & Failure Modes

*   **Normal commit with large benign diff under cap:** `git` completes normally (`res.status === 0`), temp file size `<= maxStreamBytes`, scanned in 256 KB chunks as before.
*   **Oversized staged file exceeding `maxStreamBytes`:** `runCappedGit` aborts on the first chunk crossing `cap` (`written > cap`), kills `git`, exits `153`, and `scanDiffArgs` returns `staged_scan_incomplete` (`diff output is over ...`), blocking unverified commit.
*   **Timeout (`PER_CALL_MS`) fires mid-stream:** `spawnSync` sends `SIGTERM` to Node helper, whose `SIGTERM` handler `SIGKILL`s `git` and exits `1`, preventing orphaned `git` processes.
*   **Hostile commit pathspecs (`$(...)`, `;...`):** Passed solely as argv elements to `spawn('git', args)` with `shell: false` (default), never parsed by any shell.

## Files

*   `scripts/staged-secret-gate.js`
*   `tests/staged-scan-worktree.test.js`
*   `.changeset/staged-scan-data-uri-window.md`
*   `docs/designs/2026-12-29-staged-scan-size-cap.md`
*   `docs/designs/reviews/2026-12-29-staged-scan-size-cap/comprehension.md`
*   `docs/designs/reviews/2026-12-29-staged-scan-size-cap/adversarial.md`
*   `docs/designs/reviews/2026-12-29-staged-scan-size-cap/readiness.md`
