# Design Doc: Stream Large Staged Diffs in Commit Secret Scan (#7101)

- **Issue:** https://github.com/IgorGanapolsky/ThumbGate/issues/7101
- **Date:** 2026-12-28
- **Status:** Draft for Elephant-Goldfish review

## Problem

`scripts/staged-secret-gate.js` inspects staged additions before `git commit` executes by running `git diff --cached -U0 --no-color --text --no-ext-diff --no-textconv` via `child_process.spawnSync` with `maxBuffer: 16 * 1024 * 1024` (`MAX_BUFFER`).

When any branch based before commit `b951ae7` (which replaced large `.mp4` assets) merges `main`, the merge commit stages those videos in one atomic commit. Because `DIFF_FLAGS` includes `--text` (required so `.gitattributes -diff` cannot mask a text secret), `git diff` emits the binary diff as text, exceeds the 16 MB pipe buffer, and aborts with `ENOBUFS`. `scanStagedForCommit` then denies the commit with `"Commit scan incomplete (over 16 MB of changes...); commit it in smaller parts"`. A Git merge commit cannot be split into smaller parts, leaving branches permanently blocked from merging `main` locally unless the scan is bypassed.

## Goals & Non-Goals

### Goals
1. Scan staged commits (including merges from `main` carrying >16 MB of binary/text diffs) in full without hitting Node's `spawnSync` `ENOBUFS` pipe-buffer limit, and pass or fail strictly on whether secrets are found.
2. Keep `scanStagedForCommit(toolName, toolInput, cwd)` 100% synchronous and backward-compatible with all existing callers (`scripts/gates-engine.js`, `tests/staged-scan-worktree.test.js`, `tests/commit-secret-and-rm-gates.test.js`, `tests/unblock.test.js`, `tests/trust8-false-blocks.test.js`).
3. Keep `--text` active so `.gitattributes -diff` files continue to be scanned for secrets.
4. Keep memory usage `O(1)` (~1 MB) and regex execution linear `O(N)` even when binary files contain multi-megabyte lines without `\n`.
5. Preserve fail-closed behavior on timeouts (`PER_CALL_MS = 10s`, shared `scanBudgetMs()` 20s default / 50s cap), disk-space exhaustion, unreadable temp directories, or pathological diffs exceeding `MAX_STREAM_BYTES` (`256 MB`).
6. Keep `git add <large-file> && git commit` working for files between 16 MB and `MAX_STREAM_BYTES` via the same bounded-chunk reader.

### Non-Goals
- Changing `scanStagedForCommit` to async (breaks synchronous PreToolUse hook pipeline and all unit callers).
- Skipping binary files by extension or removing `--text` (would create a `.gitattributes -diff` / fake-extension secret exfiltration bypass).
- Raising `scanBudgetMs()` past `MAX_SCAN_BUDGET_MS` (`50s`) or `PER_CALL_MS` past `10s` (must stay under host hook timeouts).
- Changing `git(args, dir, opts)`'s low-level in-memory contract (`MAX_BUFFER = 16 MB`) for metadata commands (`rev-parse`, `ls-files`) or existing unit tests that inject a mock `spawn` returning `ENOBUFS`.
- Detecting secrets split across multiple distinct diff hunks or across removed (`-`) lines.

## Proposed Design

### 1. Single-Spawn Temp-FD Streaming for `git diff` (`scanDiffToFindings`)

Instead of buffering `git diff` stdout into a JS string via `spawnSync`'s 16 MB pipe buffer (or wasting time/RAM on a failed 16 MB attempt before retrying), `scanDiffArgs(args, dir, findings, seen, causes, opts)` streams `git diff` stdout directly into a private temporary file descriptor:

1. **Time-budget check:** Compute `remaining = deadline ? deadline - now() : scanBudgetMs()`. If `remaining <= 0`, record `scan time budget of ${scanBudgetMs() / 1000} s used up` in `causes` and return immediately without spawning `git`.
2. **Private temp file allocation:** Create a mode `0o700` temp directory via `fs.mkdtempSync(path.join(os.tmpdir(), 'tg-diff-scan-'))` and open `diff.out` with `fs.openSync(tmpFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600)`.
   - If `fs.statfsSync` is available on the runtime, verify free bytes (`bavail * bsize`) are at least `MIN_TMP_FREE_BYTES` (default `Math.min(maxStreamBytes, 64 * 1024 * 1024)` when `maxStreamBytes` is overridden in tests, or `maxStreamBytes` in production: `256 MB`). If insufficient space, close/clean up and record `not enough temp space for commit scan` in `causes` (fail closed).
   - If creating the temp dir/file fails due to read-only or permission-restricted `os.tmpdir()` (`EACCES`, `EPERM`, `EROFS`), fall back to the existing in-memory `git(args, dir)` + `addedLines` + `matchLines` path so read-only container environments still scan diffs `<= 16 MB` and fail closed on `> 16 MB`.
3. **Single `spawnSync` directly to `fd`:**
   ```js
   spawn('git', [...SCAN_CONFIG, ...args], {
     cwd: dir,
     stdio: ['ignore', fd, 'ignore'],
     timeout: Math.min(remaining, PER_CALL_MS),
     env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
   });
   ```
   - `stdio: ['ignore', fd, 'ignore']` bypasses Node's `maxBuffer` completely on both stdout and stderr — `ENOBUFS` cannot occur regardless of diff size.
   - If `res.error || res.signal`, report the exact same diagnostic format as `git()` (`ETIMEDOUT` / `git stopped`, elapsed `ms`, `git diff`, folder existence) into `causes` and stop.
   - If `res.status !== 0`, treat as non-repo / invalid pathspec and return without blocking (identical to `git()`).
4. **Hard size ceiling (`MAX_STREAM_BYTES = 256 * 1024 * 1024`):**
   - Check `fs.fstatSync(fd).size`. If `size > maxStreamBytes`, push `diff output is over ${Math.round(maxStreamBytes / (1024 * 1024))} MB` into `causes` and do not scan an unbounded artifact.
5. **Bounded-Memory Incremental Unified-Diff Scanner (`scanDiffFd`):**
   - Read `fd` from offset `0` in `CHUNK_SIZE = 256 * 1024` byte chunks using a reusable `Buffer.allocUnsafe(CHUNK_SIZE)` and `new StringDecoder('utf8')`.
   - Before each chunk read, verify `deadline && now() > deadline`; if expired, push `scan time budget of ${scanBudgetMs() / 1000} s used up` into `causes` and stop (preserving any findings already discovered).
   - Feed decoded text into `createDiffLineScanner(onAddedSegment)`:
     - Tracks `file` (from `+++ b/...` outside hunks), `inHunk` (reset on `diff --git `, entered on `@@`), and per-line state: `lineBuf`, `lineState` (`'start' | 'added' | 'ignored'`).
     - On `\n`: finalizes the current line.
       - If `lineState === 'start'`: parses full line using the exact same rules as `addedLines()` (`diff --git `, `!inHunk && +++ `, `!inHunk && --- `, `@@`, `inHunk && +`). For `inHunk && +`, calls `matchSegment(file, line.slice(1), findings, seen, /* isWindow */ false)`.
       - If `lineState === 'added'` (continuation of a long `> 64 KiB` added line): calls `matchSegment(file, lineBuf, findings, seen, /* isWindow */ true)`.
       - Resets `lineBuf = ''`, `lineState = 'start'`.
     - When `lineBuf.length >= MAX_LINE_WINDOW` (`64 * 1024` chars) **without** encountering `\n` (typical for binary `.mp4` diffs or minified bundles):
       - If `lineState === 'start'`:
         - If `inHunk && lineBuf.startsWith('+')`: transitions to `lineState = 'added'`, strips the leading `'+'`, scans `lineBuf` via `matchSegment`, and retains only the last `OVERLAP_CHARS = 512` chars in `lineBuf`.
         - Otherwise (`diff --git`, `---`, `+++`, `@@`, or `-` removed line > 64 KiB): if `lineBuf.startsWith('diff --git ')` sets `inHunk = false`; if `lineBuf.startsWith('@@')` sets `inHunk = true`; transitions to `lineState = 'ignored'` and clears `lineBuf = ''`.
       - If `lineState === 'added'`: scans `lineBuf` via `matchSegment` and retains only `lineBuf.slice(-OVERLAP_CHARS)`.
       - If `lineState === 'ignored'`: clears `lineBuf = ''`.
     - After EOF (`bytesRead === 0`), flushes `decoder.end()` and finalizes any trailing unterminated line.
6. **Guaranteed cleanup:** Always close `fd` and `fs.rmSync(tmpDir, { recursive: true, force: true })` in `finally`.

### 2. Streaming Large Files in `stagedByCommandLines`

For `git add <file> && git commit` (and `git add . && git commit`):
1. Replace the tracked working-tree diff call `git(['diff', baseTree(dir), ...DIFF_FLAGS], dir)` with the same streaming `scanDiffArgs()` helper so `git add -A && git commit` on a >16 MB tracked diff also avoids `ENOBUFS`.
2. For each file on disk in `files`:
   - If `st.size > maxStreamBytes` (256 MB), record `${path.basename(abs)} is over ${Math.round(maxStreamBytes / (1024 * 1024))} MB` in `causes` and skip.
   - Otherwise, if `st.size <= MAX_BUFFER` (16 MB), keep the direct read (or always stream via `scanFileStream(abs, rel, ...)` using the same `256 KiB` chunk + `64 KiB` line window + `512` char overlap reader, respecting `scanDeadline`). Always streaming files `> MAX_BUFFER` via `scanFileStream` guarantees `O(1)` memory for `git add video.mp4 && git commit` while keeping small files fast and exact.

### 3. Finding Matching & `secret-allow` Parity

Extract a shared `matchLineText(file, text, findings, seen)` helper used by both `matchLines(lines)` (public export, unchanged behavior) and the streaming diff/file scanners:
- Tests every pattern in `SECRET_PATTERNS` (skipping `generic_assignment` and `pem_private_key`, identical to current `matchLines`).
- Tests the static PEM regex `/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/`.
- Deduplicates per `(id, file, fingerprint)` (and per `(pem_private_key, file)`).
- Every finding from `scanDiffArgs` and `stagedByCommand` flows into the exact same `secret-allow.isAllowed(root, f)` check in `scanInvocations()`.
- Update `incompleteReason(causes)` size-cause regex from `/16 MB|untracked files/` to `/\b\d+\s*MB\b|untracked files/` so both `"over 16 MB"` (existing tests) and `"over 256 MB"` receive `"commit it in smaller parts"`, while temp-space / timeout causes receive retry/operational advice.

## Alternatives Considered

1. **Raise `MAX_BUFFER` (e.g., to 128 MB or 512 MB):**
   - Rejected: still fails with `ENOBUFS` above the chosen cap, allocates huge contiguous V8 strings (`diffText.split('\n')` can multiply RAM 3–5x and trigger OOM kills on large merges), and still runs regexes over multi-megabyte binary lines without `\n`.
2. **Per-file `git diff --cached --name-only` followed by `git diff --cached -- <file>` per file:**
   - Rejected: still fails with `ENOBUFS` on any single file whose diff exceeds 16 MB (a single 18 MB `.mp4` fails immediately), and spawns `N` sequential `git` processes on merges touching hundreds of files, exhausting the 10s/20s hook time budget.
3. **Drop `--text` or ignore binary extensions (`.mp4`, `.png`, etc.):**
   - Rejected: weakens security (`.gitattributes -diff` bypasses detection and breaks an explicit regression test in `tests/commit-secret-and-rm-gates.test.js`), and does not solve large text merges (e.g., lockfiles, fixtures, generated JSON/SVG).
4. **Make `scanStagedForCommit` async with `child_process.spawn` pipe streaming:**
   - Rejected: `scanStagedForCommit` is called synchronously from `scripts/gates-engine.js` (`evaluateToolCall`) and 4 synchronous test suites; converting the entire PreToolUse engine to async is out of scope and high-risk.

## Accepted Trade-offs

1. **Temp-disk requirement during diff streaming (up to `MAX_STREAM_BYTES = 256 MB`):** Streaming `git diff` stdout to a private `0o600` temp file avoids Node's `spawnSync` pipe buffer limit synchronously, at the cost of temporarily writing the diff to `os.tmpdir()` for the duration of the scan (typically milliseconds to a few seconds). Mitigated by `0o700` dir + `0o600` `O_EXCL` file, `statfsSync` free-space pre-check, `256 MB` hard size cap, `10s` per-call timeout, guaranteed `finally` unlink, and automatic in-memory fallback when `os.tmpdir()` is read-only.
2. **Hard 256 MB ceiling:** Diffs larger than `256 MB` still fail closed as `staged_scan_incomplete` rather than risking `/tmp` disk exhaustion or exceeding the 20s hook budget.
3. **`lineFingerprint` on >64 KiB single lines:** For normal lines (`<= 64 KiB`), `lineFingerprint` is byte-for-byte identical to today (`secret-allow` fully compatible). For a secret embedded inside a single newline-less line exceeding `64 KiB`, `lineFingerprint` hashes the 64 KiB window containing the secret rather than the entire multi-megabyte line; `thumbgate unblock secret-path` is rarely needed on multi-megabyte binary lines, and the secret is still detected and blocked.
4. **Single-pass `statfsSync` pre-check vs mid-write disk quota:** Node's `spawnSync` cannot throttle bytes written by `git` mid-process; we bound worst-case temp growth via the `statfsSync` pre-check + `PER_CALL_MS = 10s` timeout + post-spawn `fstatSync` cap + immediate `finally` cleanup.

## Detailed Implementation Plan

All production changes live in `scripts/staged-secret-gate.js`:

1. **Constants:**
   - Keep `MAX_BUFFER = 16 * 1024 * 1024` (used by `git()` and small-file fast path).
   - Add `MAX_STREAM_BYTES = 256 * 1024 * 1024`, `CHUNK_SIZE = 256 * 1024`, `MAX_LINE_WINDOW = 64 * 1024`, `OVERLAP_CHARS = 512`.
2. **Helper `matchLineText(file, text, findings, seen)`:**
   - Shared single-line matcher used by `matchLines(lines)` and the streaming scanner. Static regexes only (zero dynamic `new RegExp`).
3. **Helper `createDiffLineScanner(onAddedLine)`:**
   - Stateful unified-diff parser handling arbitrary chunk splits, `diff --git`, `+++ b/...`, `--- `, `@@`, `+` added lines, and `> 64 KiB` newline-less lines with `512`-char overlap.
4. **Helper `scanDiffFd(fd, { deadline, now, onAddedLine })`:**
   - Reads `fd` in `CHUNK_SIZE` chunks with `StringDecoder('utf8')`, enforcing `deadline` before each read; returns `{ incomplete, cause }`.
5. **Helper `scanFileStream(absPath, relPath, { deadline, now, maxStreamBytes, onLine })`:**
   - Streams a single file on disk in `CHUNK_SIZE` chunks with `MAX_LINE_WINDOW` / `OVERLAP_CHARS` windowing, enforcing `deadline` and `maxStreamBytes`.
6. **Helper `scanDiffArgs(args, dir, { spawn, now, deadline, maxStreamBytes, tmpRoot })`:**
   - Checks remaining budget, checks `statfsSync` free space when available, allocates `0o700` temp dir + `0o600` `O_EXCL` file, spawns `git` with `stdio: ['ignore', fd, 'ignore']`, verifies `fstatSync(fd).size <= maxStreamBytes`, runs `scanDiffFd`, collects findings/causes, cleans up in `finally`.
   - Falls back to in-memory `git()` ONLY on read-only/permission errors (`EACCES`, `EPERM`, `EROFS`) creating the temp file.
7. **Wire `scanInvocations` and `stagedByCommand`:**
   - Replace `git(args, dir)` + `addedLines(res.out)` in `scanInvocations` and the tracked-diff call in `stagedByCommand` with `scanDiffArgs`.
   - In `stagedByCommand`, stream files with `st.size > MAX_BUFFER && st.size <= maxStreamBytes` via `scanFileStream` instead of refusing at 16 MB.
   - Preserve exact root-relative path normalization and `secret-allow.isAllowed(root, f)` filtering.
   - Update `incompleteReason(causes)` to match `/\b\d+\s*MB\b|untracked files/` for size advice.
8. **Exports:**
   - Keep every existing export (`git`, `incompleteReason`, `scanBudgetMs`, `scanStagedForCommit`, `matchLines`, `commitInvocations`, `diffArgsFor`, `parseCommitFlags`, `addedLines`, `tokenize`) intact and export `scanDiffArgs`, `createDiffLineScanner`, `MAX_STREAM_BYTES` for direct unit testing.

## Risks & Edge Cases

- **Temp file leak on crash/exception:** Mitigated by `try { ... } finally { closeSync; rmSync; }`.
- **Multi-byte UTF-8 character split at 256 KiB chunk boundary:** Handled by `StringDecoder('utf8')`.
- **Secret straddling a 64 KiB line-window boundary in a newline-less binary/minified file:** Handled by retaining the trailing `512` chars as overlap before scanning the next window (longest provider secret pattern is well under 256 chars).
- **`.gitattributes -diff` file:** Still scanned because `DIFF_FLAGS` retains `--text`.
- **Same-file secret + `thumbgate unblock secret-path` allowlist:** Normal lines (`<= 64 KiB`) produce identical `file`, `id`, and `lineFingerprint(text)` values.
- **Read-only `/tmp`:** Falls back cleanly to in-memory `git()` (`<= 16 MB`), failing closed on `> 16 MB`.
- **Slow `git diff` / spent budget:** Shared `scanDeadline` is enforced both via `spawnSync` `timeout` and between every 256 KiB chunk read.

## Verification Plan

1. Add integration tests in `tests/staged-scan-worktree.test.js`:
   - Real git repository with a **>17 MB** staged binary/merge commit (clean) passes `scanStagedForCommit` without `ENOBUFS` and leaves zero temp dirs behind.
   - Real git repository with a **>17 MB** staged merge commit that ALSO adds a fake AWS key (both in a separate text file and inside a newline-less >64 KiB line straddling a window boundary) is **denied** with the exact secret finding and zero key echo.
   - `git add <18MB-file> && git commit` scans cleanly when clean and denies when a fake key is embedded past 16 MB.
   - Diff exceeding `maxStreamBytes` (tested with small override, e.g. `maxStreamBytes: 4096`) fails closed as `staged_scan_incomplete` with `"smaller parts"` advice.
   - Budget expiry mid-scan fails closed with `scan time budget ... used up`.
   - Read-only `tmpRoot` falls back to in-memory scan for small diffs and still catches secrets.
2. Run full covering test suites:
   - `node --test tests/staged-scan-worktree.test.js tests/commit-secret-and-rm-gates.test.js tests/unblock.test.js tests/trust8-false-blocks.test.js`
   - `node --test tests/design-review-gate.test.js tests/test-suite-parity.test.js tests/package-boundary.test.js`
3. Run `node scripts/egm-preflight.js --doc docs/designs/2026-12-28-staged-secret-stream-7101.md --base origin/main --head HEAD` and `node scripts/design-review-gate.js verify docs/designs/2026-12-28-staged-secret-stream-7101.md`.

## Files

- `scripts/staged-secret-gate.js`
- `tests/staged-scan-worktree.test.js`
- `tests/commit-secret-and-rm-gates.test.js`
- `docs/designs/2026-12-28-staged-secret-stream-7101.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/concepts_brief.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/comprehension.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/adversarial.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/readiness.md`
