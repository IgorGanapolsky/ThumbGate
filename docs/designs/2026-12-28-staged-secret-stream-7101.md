# Design Doc: Stream Large Staged Diffs in Commit Secret Scan (#7101)

- **Issue:** https://github.com/IgorGanapolsky/ThumbGate/issues/7101
- **Date:** 2026-12-28
- **Status:** Revised after Round 1 Comprehension & Adversarial Goldfish audits

## Problem

### How the Existing System Works
ThumbGate's PreToolUse hook pipeline runs synchronously inside `scripts/gates-engine.js` (`evaluateToolCall`) before an agent's shell command executes. For any `Bash` tool call whose `toolInput.command` (or `toolInput.cmd`) contains a `git commit`, `scanStagedForCommit(toolName, toolInput, cwd)` in `scripts/staged-secret-gate.js` inspects the content that command would write into Git history:

1. `commitInvocations(command, cwd)` parses every `git commit` invocation in the shell command, resolves its effective repository directory `dir` (tracking `cd` and `git -C`), and collects any file/directory arguments passed to a preceding `git add`/`git stage` in the same shell command (because the hook runs **before** the shell executes, so `git add X && git commit` has not staged `X` into the index yet).
2. `scanInvocations(invocations, command)` resolves the repository root (`root`) via `git(['rev-parse', '--show-toplevel'], dir)` and selects the `git diff` command(s) via `diffArgsFor(flags, dir)`:
   - Plain `git commit` -> `git diff --cached ...DIFF_FLAGS`
   - `git commit -a` -> `git diff <baseTree(dir)> ...DIFF_FLAGS` (where `baseTree(dir)` returns `'HEAD'` or Git's empty tree hash on an unborn branch)
   - `git commit <paths>` -> working-tree diff on `<paths>`, plus excluded cached diff when `-i`/`--include` is set.
   - `DIFF_FLAGS` is `['-U0', '--no-color', '--text', '--no-ext-diff', '--no-textconv']`. Every internal `git` invocation prepends `SCAN_CONFIG = ['-c', 'core.fsmonitor=false']`, sets `GIT_OPTIONAL_LOCKS=0`, and shares one wall-clock deadline (`scanDeadline = Date.now() + scanBudgetMs()`, defaulting to `20 s`, configurable via `THUMBGATE_COMMIT_SCAN_MS` capped at `MAX_SCAN_BUDGET_MS = 50 s`, with `PER_CALL_MS = 10 s` per `git` call).
3. For same-command `git add <args> && git commit`, `stagedByCommandLines(dir, args)` resolves explicit files on disk; for directories / `.` / `-A` / `-u`, it diffs tracked working-tree changes against `baseTree(dir)` and enumerates untracked files (`git ls-files --others --exclude-standard -z`, capped at `MAX_UNTRACKED_FILES = 500`), then reads each file from disk up to `MAX_BUFFER = 16 MB`.
4. `addedLines(diffText)` parses unified diff headers (`diff --git ` resets `inHunk = false`; outside a hunk `+++ b/<file>` sets `file`, `+++ /dev/null` clears/sets `/dev/null` with no added lines, and `--- ` is skipped; `@@` enters `inHunk = true`; inside a hunk lines starting with `+` yield `{ file, text: line.slice(1) }`).
5. `matchLines(lines)` runs every high-confidence provider pattern in `SECRET_PATTERNS` (imported from `scripts/secret-scanner.js`, intentionally skipping `generic_assignment` to avoid noisy false positives in diffs and skipping `pem_private_key` in favor of a dedicated static PEM header check `/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/`). Each provider finding has shape `{ id, label, source: 'staged-commit', path: file, fingerprint: lineFingerprint(text), reason }`, deduplicated by `${id}:${file}:${fingerprint}` (and `pem_private_key:${file}`), then filtered against owner-approved line hashes via `scripts/secret-allow.js` (`isAllowed(root, f)`, populated by `thumbgate unblock secret-path <file>`).
6. If any step cannot finish, `scanInvocations` appends a `{ id: 'staged_scan_incomplete', label: 'Commit scan incomplete', source: 'staged-commit', path: null, reason: incompleteReason(causes) }` finding and returns `{ detected: true, provider: 'staged-commit', toolName: 'Bash', findings, commandHash: null, fileHashes: [] }` (or `null` when clean).

### The Bug (#7101)
`git(args, dir)` executes `spawnSync` with `maxBuffer: 16 * 1024 * 1024` (`MAX_BUFFER`). When a branch based before commit `b951ae7` (which replaced large `.mp4` videos) merges `main`, the merge stages those videos in one atomic commit. Because `DIFF_FLAGS` includes `--text` (required so `.gitattributes -diff` cannot hide a secret), `git diff` exceeds `16 MB`, `spawnSync` aborts with `ENOBUFS`, and `scanStagedForCommit` denies the commit with `"Commit scan incomplete (over 16 MB of changes...); commit it in smaller parts"`. A Git merge commit cannot be split into smaller parts.

## Goals & Non-Goals

### Goals
1. Scan staged commits (including merges from `main` carrying `> 16 MB` of binary/text diffs) in full without hitting Node's `spawnSync` `ENOBUFS` pipe-buffer limit, passing or failing strictly on detected secrets.
2. Keep `scanStagedForCommit(toolName, toolInput, cwd)` synchronous and preserve all existing exports (`git`, `incompleteReason`, `scanBudgetMs`, `scanStagedForCommit`, `matchLines`, `commitInvocations`, `diffArgsFor`, `parseCommitFlags`, `addedLines`, `tokenize`) and their test contracts.
3. Keep `--text` active so `.gitattributes -diff` cannot mask secrets.
4. Bound memory usage to `O(1)` (~1 MB) and regex input length to `<= 64 KiB` (`MAX_LINE_WINDOW`) across both diff streams and disk files in `stagedByCommand`, enforcing the shared `scanDeadline` across every read.
5. Fail closed (never fail open and never throw an uncaught exception) on `ENOSPC`/`EDQUOT`/`EFBIG`/`EIO`, timeouts (`PER_CALL_MS = 10 s`, shared `scanDeadline`), unreadable temp state, or diffs/files exceeding `MAX_STREAM_BYTES = 256 MB`, while preserving normal `<= 16 MB` commits in read-only or `< 256 MB` `/tmp` containers via in-memory fallback.
6. Prevent secret persistence in `/tmp` on `SIGKILL` or hook timeout by unlinking the temp file immediately after `fs.openSync` on POSIX.

### Non-Goals
- Converting `scanStagedForCommit` or `scripts/gates-engine.js` to async.
- Dropping `--text` or skipping binary extensions (`.mp4`, `.png`, etc.).
- Raising `scanBudgetMs()` above `50 s` or `PER_CALL_MS` above `10 s`.
- Modifying `git(args, dir, opts)`'s in-memory `MAX_BUFFER = 16 MB` behavior (metadata calls `rev-parse`, `ls-files`, and direct `git()` unit tests mocking `ENOBUFS` stay unchanged).
- Detecting secrets split across separate diff hunks or inside removed (`-`) lines.

## Proposed Design

### 1. Shared Line Matcher (`matchLineText`)
Extract `matchLineText(file, text, findings, seen)` from `matchLines(lines)`:
- Uses the exact same `SECRET_PATTERNS` loop (skipping `generic_assignment` and `pem_private_key`) and static PEM regex `/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/` (zero dynamic `new RegExp`).
- Computes `lineFingerprint(text)` identically so normal lines (`<= 64 KiB`) preserve exact `secret-allow.isAllowed(root, f)` parity.
- `matchLines(lines)` simply allocates `findings = []`, `seen = new Set()`, calls `matchLineText(file, text, findings, seen)` for each line, and returns `findings`.

### 2. Bounded Incremental Diff Scanner (`createDiffLineScanner`)
`createDiffLineScanner(onAddedLine)` returns `{ push(chunkText), finish() }` that processes arbitrary UTF-8 chunks with strict `O(N)` scanning (`indexOf('\n', pos)`) and guarantees `lineBuf.length <= MAX_LINE_WINDOW` (`64 * 1024` chars) at all times:

- State: `file = ''`, `inHunk = false`, `lineBuf = ''`, `lineState = 'start'` (`'start' | 'added' | 'ignored'`).
- Inside `push(chunkText)`, advance cursor `pos = 0` over `chunkText`:
  1. Find `nl = chunkText.indexOf('\n', pos)`. Let `segEnd = nl === -1 ? chunkText.length : nl`.
  2. While `pos < segEnd` and `lineBuf.length + (segEnd - pos) >= MAX_LINE_WINDOW`:
     - Compute `take = MAX_LINE_WINDOW - lineBuf.length`; append `chunkText.slice(pos, pos + take)` to `lineBuf`; advance `pos += take`.
     - Flush the window **before** continuing:
       - If `lineState === 'start'`:
         - If `inHunk && lineBuf.startsWith('+')`: transition `lineState = 'added'`; call `onAddedLine(file, lineBuf.slice(1))`; set `lineBuf = lineBuf.slice(1).slice(-OVERLAP_CHARS)` (`OVERLAP_CHARS = 512`).
         - Else: update `inHunk = false` if `lineBuf.startsWith('diff --git ')`, or `inHunk = true` if `lineBuf.startsWith('@@')`; transition `lineState = 'ignored'`; set `lineBuf = ''`.
       - Else if `lineState === 'added'`: call `onAddedLine(file, lineBuf)`; set `lineBuf = lineBuf.slice(-OVERLAP_CHARS)`.
       - Else (`'ignored'`): set `lineBuf = ''`.
  3. Append remaining `chunkText.slice(pos, segEnd)` to `lineBuf` (guaranteed `< MAX_LINE_WINDOW`).
  4. If `nl !== -1`: finalize the line:
     - If `lineState === 'start'`:
       - If `lineBuf.startsWith('diff --git ')` -> `inHunk = false`.
       - Else if `!inHunk && lineBuf.startsWith('+++ ')` -> `file = lineBuf.slice(4).replace(/^b\//, '')`.
       - Else if `!inHunk && lineBuf.startsWith('--- ')` -> ignore.
       - Else if `lineBuf.startsWith('@@')` -> `inHunk = true`.
       - Else if `inHunk && lineBuf.startsWith('+')` -> `onAddedLine(file, lineBuf.slice(1))`.
     - Else if `lineState === 'added'` and `lineBuf.length > 0`: `onAddedLine(file, lineBuf)`.
     - Reset `lineBuf = ''`, `lineState = 'start'`, advance `pos = nl + 1`.
- `finish()` flushes any final unterminated line using the exact same finalization rules as step 4.

### 3. Single-Spawn Unlinked Temp-FD Diff Streaming (`scanDiffArgs`)
`scanDiffArgs(args, dir, opts = {})` accepts `{ spawn = spawnSync, now = Date.now, deadline = scanDeadline, maxStreamBytes = MAX_STREAM_BYTES, minTmpFreeBytes = maxStreamBytes, tmpRoot = os.tmpdir(), isRepo = null }` and returns `{ findings, causes }` (never throwing uncaught filesystem exceptions):

1. **Budget check:** `remaining = deadline ? deadline - now() : scanBudgetMs()`. If `remaining <= 0`, return `{ findings: [], causes: [\`scan time budget of ${scanBudgetMs() / 1000} s used up\`] }`.
2. **Pre-spawn temp-space check & fallback helper:**
   - Helper `fallbackInMemory(fallbackNote)`: invokes existing `git(args, dir, { spawn, now, deadline })`; if `res.incomplete`, records `res.cause` (appending `fallbackNote` when `fallbackNote` explains why temp streaming was skipped, e.g. `not enough temp space`); parses `addedLines(res.out)` -> `matchLineText` and returns `{ findings, causes }`.
   - Before `mkdtempSync`, if `typeof fs.statfsSync === 'function'`, check `statfsSync(tmpRoot)` inside its own `try/catch`:
     - If `bavail * bsize < minTmpFreeBytes`, call `fallbackInMemory('not enough temp space for streaming commit scan')` so normal `<= 16 MB` commits still succeed on small `/tmp` containers while `> 16 MB` commits fail closed with both size and temp-space causes.
     - If `statfsSync` throws `ENOSYS`/`EINVAL`, ignore the pre-check and proceed to temp allocation; if it throws `ENOENT`/`ENOTDIR`/`EACCES`/`EPERM`/`EROFS`, call `fallbackInMemory()`.
3. **Private unlinked FD allocation:**
   - Inside `try`, create `tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'tg-diff-scan-'))` (`0o700`) and open `tmpFile = path.join(tmpDir, 'diff.out')` via `fs.openSync(tmpFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600)`.
   - If allocation throws `EACCES`, `EPERM`, `EROFS`, `ENOENT`, or `ENOTDIR`, fall back cleanly to `fallbackInMemory()`. If it throws `ENOSPC`, `EMFILE`, `ENFILE`, or any other I/O error, return fail-closed `{ findings: [], causes: [\`temp file setup failed: ${err.code || err.message}\`] }`.
   - **POSIX zero-persistence unlink:** When `process.platform !== 'win32'`, immediately call `fs.unlinkSync(tmpFile)` and `fs.rmdirSync(tmpDir)` (best-effort) *before* spawning `git`. Only the open file descriptor `fd` remains, so even on `SIGKILL` or hook timeout, zero named secret files or temp bytes remain in `/tmp`. On Windows (where open files cannot be unlinked), `finally` closes `fd` and removes `tmpDir`.
4. **Spawn `git diff` with bounded `stderr` capture:**
   ```js
   const res = spawn('git', [...SCAN_CONFIG, ...args], {
     cwd: dir,
     stdio: ['ignore', fd, 'pipe'],
     encoding: 'utf8',
     maxBuffer: STDERR_MAX_BUFFER, // 64 KiB — observes git errors; overflows fail closed via ENOBUFS
     timeout: Math.min(remaining, PER_CALL_MS),
     env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
   });
   ```
   - Inspect `size = fs.fstatSync(fd).size` inside `try/catch` (any `fstatSync` error fails closed into `causes`).
   - If `res.error || res.signal`: format diagnostic identically to `git()` (`ENOBUFS` -> `over 16 MB of changes`, `ETIMEDOUT` -> `git ran out of time`, else `git stopped`, with `code, ms, git diff, folder`), push to `causes`, and return.
   - **Fail-closed `res.status !== 0` handling (prevents `ENOSPC`/`EIO` fail-open):**
     - If `size > maxStreamBytes`: push `diff output is over ${Math.round(maxStreamBytes / (1024 * 1024))} MB` to `causes` and return.
     - If `res.status !== 0`:
       - Read `stderr = String(res.stderr || '').trim()`.
       - If `size > 0` (git already validated repo/pathspec and failed mid-write) OR `/no space left|write failure|disk quota|file too large|i\/o error|enospc|edquot|efbig/i.test(stderr)`: push `git diff failed mid-scan (exit ${res.status}${stderr ? `: ${stderr.slice(0, 120)}` : ''})` to `causes` (fail closed!).
       - Else if `isRepo === false` or `/not a git repository|did not match any file|unknown revision|bad revision|ambiguous argument|outside repository/i.test(stderr)`: treat as benign non-repo/bad-pathspec and return `{ findings: [], causes: [] }`.
       - Else (unexpected non-zero exit inside a valid repo): fail closed (`git diff exited with status ${res.status}`).
5. **Streaming chunk read (`scanDiffFd`):**
   - If `size > maxStreamBytes`: push `diff output is over ${Math.round(maxStreamBytes / (1024 * 1024))} MB` and return.
   - Loop reading `fd` from `offset = 0` using `Buffer.allocUnsafe(CHUNK_SIZE)` (`256 KiB`) and `new StringDecoder('utf8')`.
   - Before each `fs.readSync`, check `deadline && now() > deadline`; if exceeded, push `scan time budget of ${scanBudgetMs() / 1000} s used up` and break (preserving any findings already detected).
   - Wrap `fs.readSync` in `try/catch` so `EIO` fails closed into `causes` instead of throwing.
   - Feed `decoder.write(buf.subarray(0, bytesRead))` into `scanner.push(...)`, and on EOF feed `decoder.end()` + `scanner.finish()`.
6. **Cleanup:** `finally` always closes `fd` and (if still present, e.g. Windows) calls `fs.rmSync(tmpDir, { recursive: true, force: true })`.

### 4. Streaming Files & Root-Relative Normalization in `stagedByCommand`
Refactor `stagedByCommandLines(dir, args)` into `stagedByCommand(dir, args, root, opts = {})` returning `{ findings, causes }`:
- When `wholeTree` is true, scan tracked working-tree changes via `scanDiffArgs(['diff', baseTree(dir), ...DIFF_FLAGS], dir, { ...opts, isRepo: Boolean(root) })` (already repo-root-relative; never re-relativized).
- For every disk file `abs` in `files`:
  - Check `deadline && now() > deadline` before each file; if exceeded, push `scan time budget of ${scanBudgetMs() / 1000} s used up` and stop.
  - Compute normalized repo-root-relative path `rel = root ? path.relative(root, abs).split(path.sep).join('/') : path.relative(dir, abs).split(path.sep).join('/')` *before* scanning, so `f.path` and `f.reason` match `secret-allow.isAllowed(root, f)`.
  - Stream **every** file through `scanFileStream(abs, rel, findings, seen, { deadline, now, maxStreamBytes })`:
    - Checks `st.size > maxStreamBytes` before opening (and tracks cumulative `bytesRead > maxStreamBytes` while reading so a file growing mid-read cannot exceed the cap); records `${path.basename(abs)} is over ${Math.round(maxStreamBytes / (1024 * 1024))} MB`.
    - Reads in `CHUNK_SIZE` (`256 KiB`) chunks via `StringDecoder('utf8')`, enforcing `deadline` per chunk and applying the exact same `indexOf('\n', pos)` + `MAX_LINE_WINDOW` (`64 KiB`) + `OVERLAP_CHARS` (`512`) line windowing, calling `matchLineText(rel, line, findings, seen)`, and flushing `decoder.end()` + trailing line at EOF.
- Update `incompleteReason(causes)` with three clear branches:
  - `/folder missing/` -> literal path advice.
  - `/temp space/` -> free space in `os.tmpdir()` or set `TMPDIR` advice.
  - `/\bover \d+\s*MB\b|untracked files/` -> `"commit it in smaller parts"` advice (anchored so directory names containing `MB` cannot false-match).
  - Any other cause -> existing retry / `git status` advice.

## Alternatives Considered

1. **Raise `MAX_BUFFER` (e.g., 128 MB / 512 MB):** Rejected — still fails with `ENOBUFS` above the cap, spikes V8 heap 3–5x on `.split('\n')`, and runs regexes over unbounded single lines.
2. **Per-file `git diff --cached -- <file>`:** Rejected — still hits `ENOBUFS` on any single `> 16 MB` file and spawns `N` sequential git processes on large merges (blowing the 10 s / 20 s budget).
3. **Drop `--text` or skip binary extensions:** Rejected — breaks `.gitattributes -diff` secret coverage (`tests/commit-secret-and-rm-gates.test.js`) and leaves large text merges unfixed.
4. **Convert `scanStagedForCommit` to async:** Rejected — breaks synchronous `scripts/gates-engine.js` and 4 test suites.

## Accepted Trade-offs

1. **Unlinked temp FD up to `MAX_STREAM_BYTES = 256 MB`:** Uses temporary filesystem storage during `git diff` on systems with sufficient free temp space, unlinked immediately on POSIX so no named secret file lingers on `SIGKILL`. Falls back to in-memory `git()` (`<= 16 MB`) when temp space is insufficient or `os.tmpdir()` is read-only.
2. **Hard 256 MB ceiling:** Diffs or added files larger than `256 MB` still fail closed (`staged_scan_incomplete`).
3. **Windowed lines (`> 64 KiB`) fingerprint & overlap duplicates:** Normal lines (`<= 64 KiB`) produce identical `lineFingerprint(text)` values (`secret-allow` 100% compatible). On rare newline-less lines exceeding `64 KiB`, `lineFingerprint` hashes the 64 KiB window; a secret sitting inside the 512-char overlap tail may be emitted in both adjacent windows (still blocked, never missed).
4. **No mid-write byte cap inside `spawnSync`:** Node's `spawnSync` cannot throttle `git`'s stdout writes mid-process; bounded by `statfsSync` pre-check, `PER_CALL_MS = 10 s` timeout, POSIX immediate unlink (zero disk leak on kill), and post-spawn `fstatSync` + fail-closed `stderr` checks.

## Detailed Implementation Plan

All production edits live in `scripts/staged-secret-gate.js`:
1. Add constants `MAX_STREAM_BYTES = 256 * 1024 * 1024`, `CHUNK_SIZE = 256 * 1024`, `MAX_LINE_WINDOW = 64 * 1024`, `OVERLAP_CHARS = 512`, `STDERR_MAX_BUFFER = 64 * 1024`; import `{ StringDecoder } = require('node:string_decoder')`.
2. Extract `matchLineText(file, text, findings, seen)` and keep `matchLines(lines)` delegating to it.
3. Implement `createDiffLineScanner(onAddedLine)` with the exact `indexOf('\n', pos)` + `MAX_LINE_WINDOW` / `OVERLAP_CHARS` loop.
4. Implement `scanDiffFd(fd, { deadline, now, onAddedLine })` and `scanFileStream(absPath, relPath, findings, seen, { deadline, now, maxStreamBytes })`.
5. Implement `scanDiffArgs(args, dir, opts)` with `statfsSync` pre-check, POSIX immediate unlink, bounded `stderr` capture, fail-closed `status !== 0` handling, `maxStreamBytes` check, and in-memory fallback on temp-unavailable errors.
6. Replace `stagedByCommandLines` with `stagedByCommand(dir, args, root, opts)` using `scanDiffArgs` + `scanFileStream` with explicit `root`-relative paths and per-file `scanDeadline` checks; wire `scanInvocations` to pass `isRepo: Boolean(root)`.
7. Update `incompleteReason(causes)` with `/temp space/` and anchored `/\bover \d+\s*MB\b|untracked files/`.
8. Keep all existing exports intact and additionally export `scanDiffArgs`, `createDiffLineScanner`, `scanFileStream`, `MAX_STREAM_BYTES`.

## Verification Plan

1. Add tests in `tests/staged-scan-worktree.test.js` covering:
   - Clean `> 17 MB` staged binary/merge commit passes `scanStagedForCommit` with zero `ENOBUFS` and zero leftover temp dirs.
   - `> 17 MB` staged merge commit containing a fake AWS key (in a separate text file AND inside a newline-less `> 64 KiB` line straddling the window boundary) is denied without echoing the key.
   - `git add <18MB-file> && git commit` scans cleanly when clean and denies a fake key embedded past `16 MB`, and enforces `scanDeadline` across files.
   - Fail-closed `ENOSPC` / mid-write `res.status = 128` (both `size > 0` and `stderr: No space left on device`) is refused as `staged_scan_incomplete`, never failing open.
   - Diff exceeding `maxStreamBytes` (tested with `maxStreamBytes: 4096`) fails closed with `"smaller parts"` advice; insufficient `minTmpFreeBytes` / unwritable `tmpRoot` falls back cleanly for `<= 16 MB` diffs and emits temp-space advice when failing on `> 16 MB`.
   - `incompleteReason` does not false-match folder names containing `MB`.
2. Run covering test suites: `tests/staged-scan-worktree.test.js`, `tests/commit-secret-and-rm-gates.test.js`, `tests/unblock.test.js`, `tests/trust8-false-blocks.test.js`, `tests/design-review-gate.test.js`, `tests/test-suite-parity.test.js`, `tests/package-boundary.test.js`.
3. Validate with ThumbGate's design-review gates (`scripts/egm-preflight.js` for headings/coverage/size/security smells and `scripts/design-review-gate.js verify` for stamped Goldfish reports).

## Files

- `scripts/staged-secret-gate.js`
- `tests/staged-scan-worktree.test.js`
- `docs/designs/2026-12-28-staged-secret-stream-7101.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/concepts_brief.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/comprehension.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/adversarial.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/readiness.md`
