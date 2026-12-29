# Concepts Brief: Stream Large Staged Diffs in Commit Secret Scan (#7101)

- **Slug:** `2026-12-28-staged-secret-stream-7101`
- **Issue:** https://github.com/IgorGanapolsky/ThumbGate/issues/7101
- **Date:** 2026-12-28
- **Author mode:** Autonomous CTO execution (no live Q&A available; assumptions recorded below from repository code, tests, and Issue #7101).

## Problem Statement

`scripts/staged-secret-gate.js` runs `git diff --cached -U0 --no-color --text --no-ext-diff --no-textconv` via `child_process.spawnSync` with `maxBuffer: 16 * 1024 * 1024`. When a branch created before commit `b951ae7` (which replaced large `.mp4` videos) merges `main`, the merge stages those videos and `--text` expands their diff beyond 16 MB. `spawnSync` aborts with `ENOBUFS` and refuses the commit as `"Commit scan incomplete (over 16 MB of changes ...); commit it in smaller parts"` — advice that cannot be followed for a merge commit.

## Key Constraints & Assumptions (Verified from Repo)

1. **Synchronous API contract:** `scanStagedForCommit(toolName, toolInput, cwd)` is called synchronously by `scripts/gates-engine.js` and tested synchronously in `tests/staged-scan-worktree.test.js`, `tests/commit-secret-and-rm-gates.test.js`, `tests/unblock.test.js`, and `tests/trust8-false-blocks.test.js`. The fix must stay synchronous.
2. **Keep `--text` secret coverage:** `tests/commit-secret-and-rm-gates.test.js` requires that `.gitattributes` `-diff` does not hide a secret. Dropping `--text` globally is out of scope.
3. **Preserve fail-closed semantics & time budget:** A scan that times out (`PER_CALL_MS = 10s`, shared `scanBudgetMs() = 20s` default / `50s` max), runs out of temp space, or exceeds a hard disk/size ceiling (`MAX_STREAM_BYTES = 256 MB`) must still refuse with `staged_scan_incomplete` and a clear cause.
4. **Preserve `secret-allow` line-hash parity:** Normal text lines (`<= 64 KiB`) must compute the exact same `lineFingerprint(text)` as before so `thumbgate unblock secret-path <file>` continues to match.
5. **Preserve existing exported helpers:** `git()`, `addedLines()`, `matchLines()`, `incompleteReason()`, `scanBudgetMs()`, `commitInvocations()`, `diffArgsFor()`, `parseCommitFlags()`, and `tokenize()` keep their existing behavior and return shapes.
6. **Zero ReDoS / OOM on newline-less binary blobs:** Large binary blobs (`.mp4`) may contain megabytes without `\n`. The streaming scanner must bound per-line window memory (`64 KiB` window + `512` char overlap) so regex evaluation stays linear `O(N)` with constant memory `O(1)` while still catching secrets straddling window boundaries.

## Chosen Approach

Stream `git diff` stdout directly to a private `0o600` temp file descriptor (`stdio: ['ignore', fd, 'ignore']`) in a single `spawnSync` call (falling back to in-memory `git()` only if `os.tmpdir()` is unwritable), verify `statfsSync` free space before spawning and `fstatSync(fd).size <= MAX_STREAM_BYTES` afterward, then scan the file synchronously in `256 KiB` UTF-8 chunks (`StringDecoder`) using an incremental unified-diff state machine (`diff --git` / `+++ ` / `@@` / `+`) with bounded `64 KiB` line windows and `512`-character overlap, cleaning up the temp file and directory in `finally`. Apply the same bounded-chunk file reader to large files (>16 MB up to `MAX_STREAM_BYTES`) in `stagedByCommandLines()`.
