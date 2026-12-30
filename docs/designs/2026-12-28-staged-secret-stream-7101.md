# Design Doc: Stream Large Staged Diffs in Commit Secret Scan (#7101)

- **Issue:** https://github.com/IgorGanapolsky/ThumbGate/issues/7101
- **Date:** 2026-12-28
- **Status:** Revised after Round 3 Adversarial audit (fixed `lineState` dispatch, narrowed fallback/Windows/throughput trade-offs)

## Problem

### How the Existing System Works
ThumbGate's PreToolUse hook pipeline runs synchronously inside `scripts/gates-engine.js` (`evaluateToolCall`) before an agent's shell command executes. For any `Bash` tool call whose `toolInput.command` (or `toolInput.cmd`) contains a `git commit`, `scanStagedForCommit(toolName, toolInput, cwd)` in `scripts/staged-secret-gate.js` inspects the additions that command would write into Git history:

1. `commitInvocations(command, cwd)` parses every `git commit` invocation, resolves its effective repository directory `dir` (tracking `cd` and `git -C`), and collects arguments from any preceding `git add`/`git stage` in the same shell command (since the hook runs before the shell executes, those paths are not yet staged in the index).
2. `scanStagedForCommit` sets module-level `scanDeadline = Date.now() + scanBudgetMs()` (reset to `0` in `finally`; default `20 s`, configurable via `THUMBGATE_COMMIT_SCAN_MS` capped at `MAX_SCAN_BUDGET_MS = 50 s`, with `PER_CALL_MS = 10 s` per `git` call). When helpers like `git()`, `scanDiffArgs()`, or `scanFileStream()` are called directly outside `scanStagedForCommit`, `scanDeadline` is `0`, so `deadline ? deadline - now() : scanBudgetMs()` grants a fresh budget.
3. `scanInvocations(invocations, command)` resolves the repository root (`root`) via `top = git(['rev-parse', '--show-toplevel'], dir)` and selects `git diff` commands via `diffArgsFor(flags, dir)`: plain commit -> `--cached`, `-a` -> `<baseTree(dir)>` (`'HEAD'` or Git's empty tree hash), explicit `<paths>` -> working-tree diff on `<paths>` (plus `--cached` excluding `<paths>` when `-i`/`--include` is set so `<paths>` are not double-scanned). `DIFF_FLAGS` is `['-U0', '--no-color', '--text', '--no-ext-diff', '--no-textconv']`; every `git` call prepends `SCAN_CONFIG = ['-c', 'core.fsmonitor=false']` and sets `GIT_OPTIONAL_LOCKS=0`. `git(args, dir, opts)` returns `{ ok, incomplete, cause?, out }`.
4. For same-command `git add <args> && git commit`, `stagedByCommandLines(dir, args)` sets `wholeTree = true` for directories / `.` / `-A` / `-u` (running a tracked working-tree diff + `git ls-files --others --exclude-standard -z` capped at `MAX_UNTRACKED_FILES = 500`) and collects explicit/untracked disk paths into `files`, reading each up to `MAX_BUFFER = 16 MB`.
5. `addedLines(diffText)` extracts `{ file, text }` from unified diff headers (`diff --git ` resets `inHunk = false`; outside hunks `+++ b/<file>` sets `file`, `+++ /dev/null` yields no `+` lines, `--- ` is ignored; `@@` sets `inHunk = true`; inside hunks `+` lines yield `line.slice(1)`). `matchLines(lines)` runs `SECRET_PATTERNS` from `scripts/secret-scanner.js` (skipping `generic_assignment` and `pem_private_key`) plus static PEM header regex `/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/`, deduplicating by `${id}:${file}:${lineFingerprint(text)}` (and `pem_private_key:${file}`). `scanInvocations` filters findings against `scripts/secret-allow.js` (`isAllowed(root, f)`, managed by `thumbgate unblock secret-path <file>`) and deduplicates cross-source findings via `seenFindings`.
6. Any incomplete step appends `{ id: 'staged_scan_incomplete', label: 'Commit scan incomplete', source: 'staged-commit', path: null, reason: incompleteReason(causes) }`, returning `{ detected: true, provider: 'staged-commit', toolName: 'Bash', findings, commandHash: null, fileHashes: [] }` (or `null` when clean).

### The Bug (#7101)
`git(args, dir)` uses `spawnSync` with `maxBuffer: 16 * 1024 * 1024` (`MAX_BUFFER`). Branches based before commit `b951ae7` (which replaced large `.mp4` videos) hit `ENOBUFS` when merging `main` because `--text` expands those videos past 16 MB, refusing the merge with `"commit it in smaller parts"`, which is impossible for a merge commit.

## Goals & Non-Goals

### Goals
1. Scan staged commits (including merges carrying `> 16 MB` diffs) in full without `spawnSync` `ENOBUFS`, passing or failing strictly on detected secrets.
2. Keep `scanStagedForCommit` synchronous and preserve all existing exports (`git`, `incompleteReason`, `scanBudgetMs`, `scanStagedForCommit`, `matchLines`, `commitInvocations`, `diffArgsFor`, `parseCommitFlags`, `addedLines`, `tokenize`) and their test contracts.
3. Keep `--text` active so `.gitattributes -diff` cannot hide secrets.
4. Bound streaming buffer memory to `O(1)` (~1 MB for clean diffs) and regex input length to `<= 64 KiB` (`MAX_LINE_WINDOW`) across streaming diffs, in-memory fallback diffs, and disk files in `stagedByCommand`, enforcing `scanDeadline` across every read.
5. Fail closed (never throw uncaught exceptions) on streaming `ENOSPC`/`EDQUOT`/`EFBIG`/`EIO`, timeouts, localized/unexpected non-zero `git` exits on the streaming path, unreadable files, or inputs exceeding `MAX_STREAM_BYTES = 256 MB`, while preserving `<= 16 MB` commits in read-only or low-space `/tmp` containers via in-memory fallback.
6. Prevent secret persistence in `/tmp` on POSIX `SIGKILL` or hook timeout via immediate unlink after `fs.openSync`.

### Non-Goals
- Converting `scanStagedForCommit` or `scripts/gates-engine.js` to async.
- Dropping `--text` or skipping binary extensions.
- Raising `scanBudgetMs()` above `50 s` or `PER_CALL_MS` above `10 s`.
- Altering `git(args, dir, opts)`'s 16 MB in-memory behavior or its non-zero exit handling (metadata commands and direct unit tests stay unchanged).
- Eliminating temp-file persistence on Windows `SIGKILL` (Windows prohibits unlinking open file descriptors).
- Guaranteeing sub-20s completion for 256 MB of dense binary `--text` diff output (`256 MB` is a hard disk/size cap; CPU/wall-clock limits remain governed by `scanDeadline`).
- Detecting secrets split across separate diff hunks or inside removed (`-`) lines.

## Proposed Design

### 1. Shared Line Matcher (`matchLineText`)
Extract `matchLineText(file, text, findings, seen)` from `matchLines(lines)` with the exact same `SECRET_PATTERNS` loop, static PEM regex (zero dynamic `new RegExp`), and `lineFingerprint(text)` hashing so normal lines (`<= 64 KiB`) retain identical `secret-allow.isAllowed(root, f)` parity. `matchLines(lines)` delegates to `matchLineText`.

### 2. Bounded Incremental Diff Scanner (`createDiffLineScanner`)
`createDiffLineScanner(onAddedLine)` returns `{ push(chunkText), finish() }` processing arbitrary UTF-8 chunks in `O(N)` (`indexOf('\n', pos)`) with `lineBuf.length <= MAX_LINE_WINDOW` (`64 * 1024` chars) and strict `lineState` dispatch:

- State: `file = ''`, `inHunk = false`, `lineBuf = ''`, `lineState = 'start'` (`'start' | 'added' | 'ignored'`).
- Helper `finalizeLine()` (used both on `\n` and in `finish()`):
  - `if (lineState === 'start')`:
    - `if (lineBuf.startsWith('diff --git ')) inHunk = false;`
    - `else if (!inHunk && lineBuf.startsWith('+++ ')) file = lineBuf.slice(4).replace(/^b\//, '');`
    - `else if (!inHunk && lineBuf.startsWith('--- ')) { /* ignore */ }`
    - `else if (lineBuf.startsWith('@@')) inHunk = true;`
    - `else if (inHunk && lineBuf.startsWith('+')) onAddedLine(file, lineBuf.slice(1));`
  - `else if (lineState === 'added')`:
    - `if (lineBuf.length > 0) onAddedLine(file, lineBuf);` (never re-interprets diff headers or strips leading `+` on overlap continuations).
  - `else` (`'ignored'`): no-op.
  - Always resets `lineBuf = ''` and `lineState = 'start'` (making `finish()` idempotent).
- In `push(chunkText)`, advance cursor `pos = 0` while `pos < chunkText.length`:
  1. `nl = chunkText.indexOf('\n', pos)`; `segEnd = nl === -1 ? chunkText.length : nl`.
  2. **Short-circuit `'ignored'` state:** if `lineState === 'ignored'`:
     - If `nl === -1`: `pos = segEnd; break;` (never append ignored tail bytes into `lineBuf`).
     - Else: `lineBuf = ''; lineState = 'start'; pos = nl + 1; continue;`
  3. While `pos < segEnd` and `lineBuf.length + (segEnd - pos) > MAX_LINE_WINDOW` (strictly greater than, so an exact `64 KiB` line is never double-flushed):
     - `take = MAX_LINE_WINDOW - lineBuf.length`; append `chunkText.slice(pos, pos + take)` to `lineBuf`; `pos += take`.
     - If `lineState === 'start'`:
       - If `inHunk && lineBuf.startsWith('+')`: `lineState = 'added'`; `const body = lineBuf.slice(1)`; `onAddedLine(file, body)`; `lineBuf = body.slice(-OVERLAP_CHARS)` (`OVERLAP_CHARS = 512`).
       - Else: update `inHunk` for `diff --git ` (`false`) or `@@` (`true`); `lineState = 'ignored'`; `lineBuf = ''`; break out of the inner while loop (the remainder up to `nl` is discarded by Step 2 on the next iteration or skipped immediately if `nl === -1` -> `pos = segEnd; break;`, else `lineState = 'start'; pos = nl + 1; continue;`).
     - Else (`lineState === 'added'`): `onAddedLine(file, lineBuf)`; `lineBuf = lineBuf.slice(-OVERLAP_CHARS)`.
  4. If `lineState === 'ignored'`: if `nl === -1` `{ pos = segEnd; break; }` else `{ lineBuf = ''; lineState = 'start'; pos = nl + 1; continue; }`.
  5. Append `chunkText.slice(pos, segEnd)` to `lineBuf` (`<= MAX_LINE_WINDOW`).
  6. If `nl === -1`: `pos = segEnd; break;`
  7. Otherwise (`nl !== -1`): call `finalizeLine()` and set `pos = nl + 1`.
- `finish()` calls `finalizeLine()`.

### 3. Single-Spawn Unlinked Temp-FD Diff Streaming (`scanDiffArgs` & `scanDiffFd`)
Module constants: `MAX_STREAM_BYTES = 256 * 1024 * 1024`, `DEFAULT_MIN_TMP_FREE_BYTES = 32 * 1024 * 1024`, `CHUNK_SIZE = 256 * 1024`, `MAX_LINE_WINDOW = 64 * 1024`, `OVERLAP_CHARS = 512`, `STDERR_MAX_BUFFER = 1 * 1024 * 1024`.
Helper `formatSizeCap(bytes)` formats `>= 1 MiB` as `${Math.round(bytes / (1024 * 1024))} MB` and smaller test overrides as `${Math.max(1, Math.round(bytes / 1024))} KB` (avoiding `"over 0 MB"`).

`scanDiffArgs(args, dir, opts = {})` accepts `{ spawn = spawnSync, now = Date.now, deadline = scanDeadline, maxStreamBytes = MAX_STREAM_BYTES, minTmpFreeBytes = Math.min(maxStreamBytes, DEFAULT_MIN_TMP_FREE_BYTES), tmpRoot = os.tmpdir(), isRepo = null }` and returns `{ findings, causes }` (never throwing uncaught filesystem exceptions):

1. **Budget check:** `remaining = deadline ? deadline - now() : scanBudgetMs()`. If `remaining <= 0`, return `{ findings: [], causes: [\`scan time budget of ${scanBudgetMs() / 1000} s used up\`] }`. Compute `effectiveDeadline = deadline || (now() + scanBudgetMs())` so standalone direct callers also bound the subsequent `scanDiffFd` read loop.
2. **In-memory fallback helper (`fallbackInMemory(fallbackNote)`):** Calls `git(args, dir, { spawn, now, deadline })`; if `res.incomplete`, records `res.cause` (and pushes `fallbackNote` if present); if `res.out` exceeds `maxStreamBytes` (byte length), pushes `diff output is over ${formatSizeCap(maxStreamBytes)}`; otherwise feeds `res.out` through `createDiffLineScanner` -> `matchLineText` so fallback also honors the `<= 64 KiB` regex window bound.
3. **Pre-spawn temp-space check & unlinked FD allocation (inside one `try { ... } finally { ... }`):**
   - Before `mkdtempSync`, if `typeof fs.statfsSync === 'function'`, check `statfsSync(tmpRoot)` inside `try/catch`: if `bavail * bsize < minTmpFreeBytes`, return `fallbackInMemory('not enough temp space for streaming commit scan')`; on `ENOENT`/`ENOTDIR`/`EACCES`/`EPERM`/`EROFS`, return `fallbackInMemory('unwritable temp directory for streaming commit scan')`; on `ENOSYS`/`EINVAL` or any other `statfsSync` error (e.g., `EOVERFLOW`, `ESTALE`), ignore the pre-check and proceed to `mkdtempSync` (which fails closed on real I/O errors).
   - Inside outer `try`: `tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'tg-diff-scan-'))` (`0o700`), `tmpFile = path.join(tmpDir, 'diff.out')`, `fd = fs.openSync(tmpFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600)`.
   - On `ENOSPC`/`EDQUOT`: return `fallbackInMemory('not enough temp space for streaming commit scan')`. On `EACCES`/`EPERM`/`EROFS`/`ENOENT`/`ENOTDIR`: return `fallbackInMemory('unwritable temp directory for streaming commit scan')`. On `EMFILE`/`ENFILE`/other I/O errors: return fail-closed `{ findings: [], causes: [\`temp file setup failed: ${err.code || err.message}\`] }`.
   - **POSIX immediate unlink:** When `process.platform !== 'win32'`, immediately unlink `tmpFile` and `rmdirSync(tmpDir)` (best-effort) *before* spawning `git`. Only open `fd` remains, so zero named secret files or disk blocks linger on POSIX `SIGKILL` or hook timeout.
4. **Spawn `git diff` with deterministic English locale & 1 MiB `stderr` pipe:**
   ```js
   const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LC_MESSAGES: 'C', LANGUAGE: 'C' };
   const res = spawn('git', [...SCAN_CONFIG, ...args], {
     cwd: dir,
     stdio: ['ignore', fd, 'pipe'],
     encoding: 'utf8',
     maxBuffer: STDERR_MAX_BUFFER, // 1 MiB
     timeout: Math.min(remaining, PER_CALL_MS),
     env: gitEnv,
   });
   ```
   - If `res.error || res.signal`: format cause truthfully (`ENOBUFS` -> `git stderr exceeded 1 MB buffer`, `ETIMEDOUT` -> `git ran out of time`, else `git stopped`, with `code, ms, git diff, folder`) and return fail-closed (avoiding a wasted `fstatSync` on spawn error).
   - Measure `size = fs.fstatSync(fd).size` inside `try/catch` (errors fail closed into `causes`).
   - **Unified size cap check:** If `size > maxStreamBytes`, push `diff output is over ${formatSizeCap(maxStreamBytes)}` and return fail-closed.
   - **Fail-closed `res.status !== 0` handling:**
     - `stderr = String(res.stderr || '').trim()`. Extract `stderrSummary`: prefer the last line matching `/^(?:fatal|error):/i` (else the tail `stderr.slice(-120)`) so preceding `warning:` lines cannot truncate `No space left on device` / `File too large` before `incompleteReason` runs.
     - If `size > 0` OR `/no space left|write failure|disk quota|file too large|i\/o error|enospc|edquot|efbig/i.test(stderr)`: fail closed with `git diff failed mid-scan (exit ${res.status}${stderrSummary ? `: ${stderrSummary.slice(0, 120)}` : ''})`.
     - Else if `isRepo === false` OR `/not a git repository|did not match any file|unknown revision|bad revision|ambiguous argument|outside repository/i.test(stderr)`: benign non-repo/bad-pathspec -> return `{ findings: [], causes: [] }`.
     - Else (unexpected non-zero exit when `isRepo === true` or `isRepo === null`): fail closed (`git diff exited with status ${res.status}`).
5. **Positional streaming read (`scanDiffFd(fd, { deadline, now, onAddedLine })`):**
   - Returns `{ causes: string[] }`.
   - Reads from `offset = 0` via explicit positional `fs.readSync(fd, buf, 0, buf.length, offset)` (never `null`, since the child `git` process leaves the shared open-file-description offset at EOF!) using `CHUNK_SIZE = 256 * 1024` and `StringDecoder('utf8')`, always passing `decoder.write(buf.subarray(0, bytesRead))` (never the unsliced `buf`!) into `scanner.push(...)`.
   - Checks `deadline && now() >= deadline` before each read (pushing `scan time budget of ${scanBudgetMs() / 1000} s used up` and breaking); wraps `readSync` in `try/catch` so `EIO` pushes to `causes` without throwing; feeds `decoder.end()` through `scanner.push(...)` and calls `scanner.finish()` at EOF.
6. **Cleanup:** Outer `finally` closes `fd` (if open) and removes `tmpDir` (if still present, e.g., on Windows or early `openSync` failure).

### 4. Streaming Files, Canonical Paths & `scanInvocations` Integration
1. **`scanFileStream(absPath, relPath, findings, seen, { deadline = scanDeadline, now = Date.now, maxStreamBytes = MAX_STREAM_BYTES } = {})`:**
   - Returns `{ causes: string[] }`.
   - Computes `effectiveDeadline = deadline || (now() + scanBudgetMs())` and checks `now() >= effectiveDeadline` *before* `lstatSync`/`openSync` (pushing `scan time budget of ${scanBudgetMs() / 1000} s used up` and returning).
   - Checks `fs.lstatSync(absPath)`: if not a regular file (symlink, FIFO, socket, directory — Git commits symlinks as link target strings, not target contents), returns `{ causes: [] }` cleanly without opening. If `lstatSync` throws `ENOENT`/`EISDIR`, ignores; on `EACCES`/`EIO`/other errors, pushes fail-closed cause.
   - Opens `fd = fs.openSync(absPath, openFlags)` inside `try { ... } finally { if (fd !== null) fs.closeSync(fd); }` (using `O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0)` where supported to close even a narrow FIFO TOCTOU window; ignoring `ENOENT`/`EISDIR`/`ELOOP`, failing closed on `EACCES`/`EIO`/`EMFILE`/`ENFILE`), verifies `fstatSync(fd).isFile()` and `size <= maxStreamBytes`, then reads in `CHUNK_SIZE` chunks with positional `offset` and `decoder.write(buf.subarray(0, bytesRead))`, enforcing `now() >= effectiveDeadline` and cumulative `totalRead <= maxStreamBytes` (`${path.basename(absPath)} is over ${formatSizeCap(maxStreamBytes)}`), applying the exact same `indexOf('\n', pos)` + `> MAX_LINE_WINDOW` / `OVERLAP_CHARS` loop into `matchLineText(relPath, line, findings, seen)`, feeding `decoder.end()` through the chunk loop before flushing any trailing line at EOF.
2. **`stagedByCommand(dir, args, root, opts = {})`:**
   - Accepts `{ deadline = scanDeadline, now = Date.now, maxStreamBytes = MAX_STREAM_BYTES, isRepo = null }` and returns `{ findings, causes }`.
   - When parsing explicit `args`, checks `fs.lstatSync(abs)`: adds regular files to `files`, skips explicit symlinks cleanly (instead of triggering `wholeTree = true`), and sets `wholeTree = true` only for directories, globs, or missing patterns.
   - Threads `{ deadline: effectiveDeadline, now }` to `baseTree(dir, opts)` and `git(['ls-files', '--others', '--exclude-standard', '-z'], dir, opts)` and `scanDiffArgs(['diff', baseTree(dir, opts), ...DIFF_FLAGS], dir, { ...opts, deadline: effectiveDeadline, isRepo })`.
   - Uses `safeRealpath(p)` (`try { return fs.realpathSync(p); } catch { return path.resolve(p); }`) to compute `realRoot = root ? safeRealpath(root) : null`. For each disk file `abs` in `files`: checks `now() >= effectiveDeadline` before each file — if expired, pushes `scan time budget of ${scanBudgetMs() / 1000} s used up` to `causes` and `break`s; computes `realAbs = safeRealpath(abs)` and `rel = realRoot ? path.relative(realRoot, realAbs).split(path.sep).join('/') : path.relative(dir, abs).split(path.sep).join('/')`; passes **raw uncanonicalized `abs`** (preserving `lstatSync` symlink detection!) and `rel` to `scanFileStream(abs, rel, findings, seen, { ...opts, deadline: effectiveDeadline })`.
3. **`scanInvocations(invocations, command)`:**
   - Runs `top = git(['rev-parse', '--show-toplevel'], dir)`: if `top.incomplete`, pushes `top.cause` to `causes`; sets `isRepo = top.ok ? true : top.incomplete ? null : false`.
   - Collects findings/causes from each `scanDiffArgs(args, dir, { isRepo })` and `stagedByCommand(dir, staged, root, { isRepo })`, then applies `secret-allow.isAllowed(root, f)` and `seenFindings` cross-source deduplication over all merged findings.
4. **`incompleteReason(causes)`:** Four mutually-exclusive advice predicates:
   - `isFolderMissing(c) = /folder missing/.test(c)` -> literal path advice.
   - `isTempSpace(c) = /temp space|no space left|disk quota|enospc|edquot|unwritable temp/i.test(c)` -> free space in `os.tmpdir()` or set `TMPDIR`.
   - `isSizeLimit(c) = /\bover \d+\s*[KM]B\b|untracked files|file too large|efbig/i.test(c)` -> `"commit it in smaller parts"`.
   - Branch 4 (`causes.some((c) => !(isFolderMissing(c) || isTempSpace(c) || isSizeLimit(c)))`) -> existing retry / `git status` advice.

## Alternatives Considered

1. **Raise `MAX_BUFFER` (128–512 MB):** Rejected — still hits `ENOBUFS` above the cap, spikes V8 heap 3–5x, and leaves single-line regex inputs unbounded.
2. **Per-file `git diff --cached -- <file>`:** Rejected — fails on any single `> 16 MB` file and spawns `N` sequential git processes on large merges.
3. **Drop `--text` or skip binary extensions:** Rejected — weakens `.gitattributes -diff` coverage (`tests/commit-secret-and-rm-gates.test.js`) and leaves large text merges unfixed.
4. **Convert `scanStagedForCommit` to async:** Rejected — breaks synchronous `scripts/gates-engine.js` and 4 test suites.
5. **Synchronous `worker_threads` + `SharedArrayBuffer`/`Atomics.wait` pipe reader:** Rejected — adds ~30–50 ms worker spin-up latency to every PreToolUse `git commit` hook invocation and non-trivial cross-thread IPC complexity compared to a single unlinked temp FD.

## Accepted Trade-offs

1. **Unlinked temp FD up to `MAX_STREAM_BYTES = 256 MB` & Windows `SIGKILL` limit:** Uses temp storage only while `git diff` runs. On POSIX (`process.platform !== 'win32'`), immediate unlink prevents named secret files or disk blocks from lingering on `SIGKILL`. On Windows, open files cannot be unlinked, so a hard `SIGKILL` or hook timeout can leave `tg-diff-scan-*/diff.out` in `%TEMP%` until OS temp cleanup (mitigated by `finally` cleanup on normal exit/exception). Containers with `< 32 MB` free `/tmp` fall back to the 16 MB in-memory path.
2. **`fallbackInMemory` preserves legacy `git()` exit handling (Non-Goal 4):** When `os.tmpdir()` is unavailable/low-space, `fallbackInMemory` delegates to existing `git()` (`maxBuffer: 16 MB`), which preserves Non-Goal 4's backward-compatibility contract for non-zero exits on small diffs while still failing closed on `ENOBUFS`, timeouts, and `> maxStreamBytes`.
3. **CPU/wall-clock throughput ceiling vs `256 MB` hard cap:** Under `--text`, dense binary files produce ~1 newline per ~256 bytes (~1M lines per 256 MB), so actual scannable binary diff throughput is CPU/time-bound by `PER_CALL_MS = 10 s` and `DEFAULT_SCAN_BUDGET_MS = 20 s` (typically tens of MB per commit on CI cores, comfortably covering Issue #7101's `> 16 MB` `.mp4` merges). `256 MB` is a hard disk/size ceiling, not a guaranteed binary-diff latency target; exceeding the time budget fails closed safely.
4. **Windowed lines (`> 64 KiB`) fingerprint & overlap duplicates:** Normal lines (`<= 64 KiB`) match `lineFingerprint(text)` byte-for-byte. On lines strictly `> 64 KiB`, `lineFingerprint` hashes the 64 KiB window and a secret inside the 512-char overlap tail may match both adjacent windows (still blocked, never missed). Clean diffs stay `O(1)` (~1 MB) memory; adversarial files containing millions of unique secrets grow `findings`/`seen` linearly up to `scanDeadline`.
5. **No mid-write byte cap inside `spawnSync`:** Bounded by `statfsSync` pre-check (`32 MB` floor), `PER_CALL_MS = 10 s` timeout, POSIX immediate unlink, post-spawn `fstatSync`, and fail-closed `stderr` checks.

## Risks & Limits

- **Binary `--text` CPU ceiling:** Mitigated by `indexOf('\n', pos)` zero-copy slicing, `<= 64 KiB` regex windows, shared `scanDeadline` checked every `256 KiB`, and fail-closed timeout reporting. Verified via wall-clock timing on a real `> 17 MB` staged binary merge commit.
- **Buffer tail corruption on short `fs.readSync`:** Prevented by always slicing `buf.subarray(0, bytesRead)` before passing to `StringDecoder.write()`.
- **Symlink/FIFO hangs in `git add . && git commit`:** Prevented by `lstatSync(abs).isFile()`, `O_NOFOLLOW`, `fstatSync(fd).isFile()`, and passing raw `abs` (not `realAbs`) to `scanFileStream`.
- **Non-English host locales:** Prevented by forcing `LC_ALL: 'C', LC_MESSAGES: 'C', LANGUAGE: 'C'` on `git diff` spawns.

## Detailed Implementation Plan

All production edits live in `scripts/staged-secret-gate.js`:
1. Add `StringDecoder`, `MAX_STREAM_BYTES = 256 * 1024 * 1024`, `DEFAULT_MIN_TMP_FREE_BYTES = 32 * 1024 * 1024`, `CHUNK_SIZE = 256 * 1024`, `MAX_LINE_WINDOW = 64 * 1024`, `OVERLAP_CHARS = 512`, `STDERR_MAX_BUFFER = 1 * 1024 * 1024`, `formatSizeCap`, `safeRealpath`.
2. Extract `matchLineText` and implement `createDiffLineScanner` with strict `lineState` dispatch in `finalizeLine()` and `'ignored'` short-circuiting.
3. Implement `scanDiffFd` (positional `readSync` + `buf.subarray(0, bytesRead)`), `scanFileStream` (pre-open deadline, `lstatSync`/`O_NOFOLLOW`/`fstatSync`, `{ causes }`), and `scanDiffArgs` (`LC_ALL: 'C'`, POSIX immediate unlink, 1 MiB `stderr`, fail-closed non-zero exit handling, `fallbackInMemory` via `createDiffLineScanner`).
4. Replace `stagedByCommandLines` with `stagedByCommand(dir, args, root, opts)` (threading `{ deadline, now }`, canonicalizing both `realRoot` and `realAbs` while passing raw `abs` to `scanFileStream`), wire `scanInvocations` with tri-state `isRepo`, and update `incompleteReason` with the 4 mutually-exclusive predicates.
5. Preserve all existing exports and additionally export `scanDiffArgs`, `createDiffLineScanner`, `scanFileStream`, `MAX_STREAM_BYTES`.

## Verification Plan

1. Add tests in `tests/staged-scan-worktree.test.js` covering:
   - Clean `> 17 MB` staged binary/merge commit passes `scanStagedForCommit` well inside `20 s` without `ENOBUFS` and leaves zero temp dirs behind.
   - `> 17 MB` staged merge commit with a fake AWS key (in a separate text file AND inside a newline-less `> 64 KiB` line straddling the window boundary) is denied without echoing the key.
   - `createDiffLineScanner` state-machine regressions: (a) `> 64 KiB` added lines whose 512-char overlap begins with `diff --git `, `@@`, or `+` still detect secrets in the tail and on the next line; (b) `> 64 KiB` removed (`-`) lines whose tail begins with `diff --git ` (followed by an added secret in the same hunk) or with `+` neither bypass the hunk nor false-positive.
   - `git add <18MB-file> && git commit` behind macOS symlinked `/private/tmp` worktree + `secret-allow` parity passes when clean, denies a key past `16 MB`, enforces `scanDeadline` across files, and skips symlinks without hanging.
   - Fail-closed `ENOSPC` / mid-write `res.status = 128` (`size > 0` and `stderr: No space left on device`), `rev-parse` timeout (`isRepo: null`), and `stderr` `ENOBUFS` refuse as `staged_scan_incomplete` with truthful causes.
   - Diff exceeding `maxStreamBytes` (including `< 1 MiB` override formatting as `KB`, not `0 MB`) fails closed with `"smaller parts"`; low `minTmpFreeBytes` / unwritable `tmpRoot` falls back for `<= 16 MB` and surfaces `TMPDIR` advice on `> 16 MB` (without appending `git status` advice); folder names containing `MB` do not trigger `"smaller parts"`.
2. Run covering suites: `tests/staged-scan-worktree.test.js`, `tests/commit-secret-and-rm-gates.test.js`, `tests/unblock.test.js`, `tests/trust8-false-blocks.test.js`, `tests/design-review-gate.test.js`, `tests/test-suite-parity.test.js`, `tests/package-boundary.test.js`.
3. Validate with `scripts/egm-preflight.js` and `scripts/design-review-gate.js verify`.

## Files

- `scripts/staged-secret-gate.js`
- `tests/staged-scan-worktree.test.js`
- `docs/designs/2026-12-28-staged-secret-stream-7101.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/concepts_brief.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/comprehension.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/adversarial.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/readiness.md`

<!-- design-review
verdict: GO
doc_sha256: d7c6ee48410b7fd9eac6c82cddd89e876c1f3912f34ec9f9556f016d4afc0317
author_run: d7588621-19dc-43cd-9376-c86998995bb5
stamped_at: 2026-12-29T05:15:07Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-28-staged-secret-stream-7101/comprehension.md
report_sha256 comprehension: 6f4eda5bf3ecc725a467ed07643716bfa0d0a24de8ac802ecfac361c527b05ac
review adversarial: docs/designs/reviews/2026-12-28-staged-secret-stream-7101/adversarial.md
report_sha256 adversarial: b5987b7b60e15fa40302b61c8b66d6119fc1ac61abc4c8732b78eccd935645f6
review readiness: docs/designs/reviews/2026-12-28-staged-secret-stream-7101/readiness.md
report_sha256 readiness: 62acc463e97c6669c8cee59c641ddeb56185ff157b9a89821f268bbca56c7c9f
-->
