# Design Doc: Stream Large Staged Diffs in Commit Secret Scan (#7101)

- **Issue:** https://github.com/IgorGanapolsky/ThumbGate/issues/7101
- **Date:** 2026-12-28
- **Status:** Revised after Round 2 Comprehension (GO) & Adversarial Goldfish audits

## Problem

### How the Existing System Works
ThumbGate's PreToolUse hook pipeline runs synchronously inside `scripts/gates-engine.js` (`evaluateToolCall`) before an agent's shell command executes. For any `Bash` tool call whose `toolInput.command` (or `toolInput.cmd`) contains a `git commit`, `scanStagedForCommit(toolName, toolInput, cwd)` in `scripts/staged-secret-gate.js` inspects the additions that command would write into Git history:

1. `commitInvocations(command, cwd)` parses every `git commit` invocation, resolves its effective repository directory `dir` (tracking `cd` and `git -C`), and collects arguments from any preceding `git add`/`git stage` in the same shell command (since the hook runs before the shell executes, those paths are not yet staged in the index).
2. `scanStagedForCommit` initializes module-level `scanDeadline = Date.now() + scanBudgetMs()` (reset to `0` in `finally`; default `20 s`, configurable via `THUMBGATE_COMMIT_SCAN_MS` capped at `MAX_SCAN_BUDGET_MS = 50 s`, with `PER_CALL_MS = 10 s` per `git` call). When helpers like `git()` or `scanDiffArgs()` are called directly outside `scanStagedForCommit`, `scanDeadline` is `0`, so `deadline ? deadline - now() : scanBudgetMs()` grants a fresh budget.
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
5. Fail closed (never fail open, never throw uncaught exceptions) on `ENOSPC`/`EDQUOT`/`EFBIG`/`EIO`, timeouts, localized/unexpected non-zero `git` exits, unreadable files, or inputs exceeding `MAX_STREAM_BYTES = 256 MB`, while preserving `<= 16 MB` commits in read-only or low-space `/tmp` containers via in-memory fallback.
6. Prevent secret persistence in `/tmp` on `SIGKILL` or hook timeout via immediate POSIX unlink after `fs.openSync`.

### Non-Goals
- Converting `scanStagedForCommit` or `scripts/gates-engine.js` to async.
- Dropping `--text` or skipping binary extensions.
- Raising `scanBudgetMs()` above `50 s` or `PER_CALL_MS` above `10 s`.
- Altering `git(args, dir, opts)`'s 16 MB in-memory behavior for metadata commands or direct unit tests.
- Detecting secrets split across separate diff hunks or inside removed (`-`) lines.

## Proposed Design

### 1. Shared Line Matcher (`matchLineText`)
Extract `matchLineText(file, text, findings, seen)` from `matchLines(lines)` with the exact same `SECRET_PATTERNS` loop, static PEM regex (zero dynamic `new RegExp`), and `lineFingerprint(text)` hashing so normal lines (`<= 64 KiB`) retain identical `secret-allow.isAllowed(root, f)` parity. `matchLines(lines)` delegates to `matchLineText`.

### 2. Bounded Incremental Diff Scanner (`createDiffLineScanner`)
`createDiffLineScanner(onAddedLine)` returns `{ push(chunkText), finish() }` processing arbitrary UTF-8 chunks in `O(N)` (`indexOf('\n', pos)`) with `lineBuf.length <= MAX_LINE_WINDOW` (`64 * 1024` chars):
- State: `file = ''`, `inHunk = false`, `lineBuf = ''`, `lineState = 'start'` (`'start' | 'added' | 'ignored'`).
- In `push(chunkText)`, advance cursor `pos = 0` while `pos < chunkText.length`:
  1. `nl = chunkText.indexOf('\n', pos)`; `segEnd = nl === -1 ? chunkText.length : nl`.
  2. While `pos < segEnd` and `lineBuf.length + (segEnd - pos) > MAX_LINE_WINDOW` (strictly greater than, so an exact `64 KiB` line is never double-flushed):
     - `take = MAX_LINE_WINDOW - lineBuf.length`; append `chunkText.slice(pos, pos + take)` to `lineBuf`; `pos += take`.
     - If `lineState === 'start'`:
       - If `inHunk && lineBuf.startsWith('+')`: `lineState = 'added'`; `const body = lineBuf.slice(1)`; `onAddedLine(file, body)`; `lineBuf = body.slice(-OVERLAP_CHARS)` (`OVERLAP_CHARS = 512`).
       - Else: update `inHunk` for `diff --git ` (`false`) or `@@` (`true`); `lineState = 'ignored'`; `lineBuf = ''`.
     - Else if `lineState === 'added'`: `onAddedLine(file, lineBuf)`; `lineBuf = lineBuf.slice(-OVERLAP_CHARS)`.
     - Else (`'ignored'`): `lineBuf = ''`.
  3. Append `chunkText.slice(pos, segEnd)` to `lineBuf` (`<= MAX_LINE_WINDOW`).
  4. If `nl === -1`: `pos = segEnd; break;`
  5. Otherwise (`nl !== -1`), finalize the line (`diff --git ` -> `inHunk = false`; `!inHunk && +++ ` -> `file = lineBuf.slice(4).replace(/^b\//, '')`; `!inHunk && --- ` -> ignore; `@@` -> `inHunk = true`; `inHunk && +` -> `onAddedLine(file, lineBuf.slice(1))`; or `lineState === 'added' && lineBuf.length > 0` -> `onAddedLine(file, lineBuf)`), reset `lineBuf = ''`, `lineState = 'start'`, and set `pos = nl + 1`.
- `finish()` finalizes any trailing unterminated line with the same rules as step 5.

### 3. Single-Spawn Unlinked Temp-FD Diff Streaming (`scanDiffArgs` & `scanDiffFd`)
`scanDiffArgs(args, dir, opts = {})` accepts `{ spawn = spawnSync, now = Date.now, deadline = scanDeadline, maxStreamBytes = MAX_STREAM_BYTES, minTmpFreeBytes = DEFAULT_MIN_TMP_FREE_BYTES, tmpRoot = os.tmpdir(), isRepo = null }` (where `DEFAULT_MIN_TMP_FREE_BYTES = Math.min(maxStreamBytes, 32 * 1024 * 1024)`, so 64–128 MB CI `/tmp` tmpfs mounts still stream 20–50 MB merges) and returns `{ findings, causes }` (never throwing uncaught filesystem exceptions):

1. **Budget check:** `remaining = deadline ? deadline - now() : scanBudgetMs()`. If `remaining <= 0`, return `{ findings: [], causes: [\`scan time budget of ${scanBudgetMs() / 1000} s used up\`] }`.
2. **In-memory fallback helper (`fallbackInMemory(fallbackNote)`):** Calls `git(args, dir, { spawn, now, deadline })`; if `res.incomplete`, records `res.cause` (and appends `fallbackNote` if present, e.g., `not enough temp space for streaming commit scan` or `unwritable temp directory for streaming commit scan`); scans `res.out` (when non-empty) through `createDiffLineScanner` -> `matchLineText` so fallback also honors the `<= 64 KiB` regex window bound.
3. **Pre-spawn temp-space check & unlinked FD allocation (inside one `try { ... } finally { ... }`):**
   - Before `mkdtempSync`, if `typeof fs.statfsSync === 'function'`, check `statfsSync(tmpRoot)` inside `try/catch`: if `bavail * bsize < minTmpFreeBytes`, return `fallbackInMemory('not enough temp space for streaming commit scan')`; ignore `ENOSYS`/`EINVAL`; fall back on `ENOENT`/`ENOTDIR`/`EACCES`/`EPERM`/`EROFS`.
   - Inside the outer `try`: `tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'tg-diff-scan-'))` (`0o700`), `tmpFile = path.join(tmpDir, 'diff.out')`, `fd = fs.openSync(tmpFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600)`.
   - On `ENOSPC`/`EDQUOT`: return `fallbackInMemory('not enough temp space for streaming commit scan')`. On `EACCES`/`EPERM`/`EROFS`/`ENOENT`/`ENOTDIR`: return `fallbackInMemory('unwritable temp directory for streaming commit scan')`. On `EMFILE`/`ENFILE`/other I/O errors: return fail-closed `{ findings: [], causes: [\`temp file setup failed: ${err.code || err.message}\`] }`.
   - **POSIX immediate unlink:** When `process.platform !== 'win32'`, immediately unlink `tmpFile` and `rmdirSync(tmpDir)` (best-effort) *before* spawning `git`. Only open `fd` remains, so zero named secret files or disk blocks linger on `SIGKILL` or hook timeout.
4. **Spawn `git diff` with deterministic English locale & 1 MiB `stderr` pipe:**
   ```js
   const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LC_MESSAGES: 'C', LANGUAGE: 'C' };
   const res = spawn('git', [...SCAN_CONFIG, ...args], {
     cwd: dir,
     stdio: ['ignore', fd, 'pipe'],
     encoding: 'utf8',
     maxBuffer: STDERR_MAX_BUFFER, // 1 MiB — absorbs autocrlf warnings while observing fatal stderr
     timeout: Math.min(remaining, PER_CALL_MS),
     env: gitEnv,
   });
   ```
   - `LC_ALL: 'C'` guarantees deterministic English Git and libc `strerror()` diagnostics across all host locales.
   - Measure `size = fs.fstatSync(fd).size` inside `try/catch` (errors fail closed into `causes`).
   - If `res.error || res.signal`: format cause truthfully (`ENOBUFS` -> `git stderr exceeded 1 MB buffer`, `ETIMEDOUT` -> `git ran out of time`, else `git stopped`, with `code, ms, git diff, folder`) and return fail-closed.
   - **Size cap check (single unified check before exit-status branching):** If `size > maxStreamBytes`, push `diff output is over ${Math.round(maxStreamBytes / (1024 * 1024))} MB` and return fail-closed.
   - **Fail-closed `res.status !== 0` handling:**
     - `stderr = String(res.stderr || '').trim()`.
     - If `size > 0` (git began emitting diff output before failing mid-stream) OR `/no space left|write failure|disk quota|file too large|i\/o error|enospc|edquot|efbig/i.test(stderr)`: fail closed with `git diff failed mid-scan (exit ${res.status}${stderr ? `: ${stderr.slice(0, 120)}` : ''})`.
     - Else if `isRepo === false` OR `/not a git repository|did not match any file|unknown revision|bad revision|ambiguous argument|outside repository/i.test(stderr)`: benign non-repo/bad-pathspec -> return `{ findings: [], causes: [] }`.
     - Else (unexpected non-zero exit when `isRepo === true` or `isRepo === null`): fail closed (`git diff exited with status ${res.status}`).
5. **Positional streaming read (`scanDiffFd(fd, { deadline, now, onAddedLine })`):**
   - Returns `{ causes: string[] }`.
   - Reads from `offset = 0` via explicit positional `fs.readSync(fd, buf, 0, buf.length, offset)` (never `null`, since the child `git` process leaves the shared open-file-description offset at EOF!) using `CHUNK_SIZE = 256 * 1024` and `StringDecoder('utf8')`.
   - Checks `deadline && now() > deadline` before each read; wraps `readSync` in `try/catch` so `EIO` pushes to `causes` without throwing; flushes `decoder.end()` + `scanner.finish()` at EOF.
6. **Cleanup:** Outer `finally` closes `fd` (if open) and removes `tmpDir` (if still present, e.g., on Windows or early `openSync` failure).

### 4. Streaming Files, Canonical Paths & `scanInvocations` Integration
1. **`scanFileStream(absPath, relPath, findings, seen, { deadline = scanDeadline, now = Date.now, maxStreamBytes = MAX_STREAM_BYTES } = {})`:**
   - Returns `{ causes: string[] }`.
   - Checks `fs.lstatSync(absPath)`: if not a regular file (e.g., symlink, FIFO, socket, directory — Git commits symlinks as link target strings, not target contents), returns `{ causes: [] }` cleanly without opening (preventing FIFO/`/dev/zero` hangs). If `lstatSync` throws `ENOENT`/`EISDIR`, ignores (git add would fail too); on `EACCES`/`EIO`/other errors, fails closed in `causes`.
   - Opens `fd = fs.openSync(absPath, 'r')` inside `try { ... } finally { closeSync }`, verifies `fstatSync(fd).isFile()` and `size <= maxStreamBytes`, then reads in `CHUNK_SIZE` chunks with positional `offset`, enforcing `deadline` and cumulative `totalRead <= maxStreamBytes` (so a file growing mid-read still fails closed with `${path.basename(absPath)} is over ${Math.round(maxStreamBytes / (1024 * 1024))} MB`), feeding lines through the exact same `indexOf('\n', pos)` + `> MAX_LINE_WINDOW` / `OVERLAP_CHARS` loop into `matchLineText(relPath, line, findings, seen)`, flushing `decoder.end()` and any trailing line at EOF. `EIO`/`EMFILE`/`ENFILE` record fail-closed `causes`.
2. **`stagedByCommand(dir, args, root, opts = {})`:**
   - Accepts `{ deadline = scanDeadline, now = Date.now, maxStreamBytes = MAX_STREAM_BYTES, isRepo = null }` and returns `{ findings, causes }`.
   - When `wholeTree` is true, scans tracked diff via `scanDiffArgs(['diff', baseTree(dir), ...DIFF_FLAGS], dir, { ...opts, isRepo })` (already repo-root-relative) and enumerates untracked files via `git(['ls-files', '--others', '--exclude-standard', '-z'], dir)`.
   - For each disk file `abs` in `files`: checks `deadline && now() > deadline` before each file; canonicalizes `abs` via `fs.realpathSync(abs)` (falling back to `abs` on error) before computing `rel = root ? path.relative(root, realAbs).split(path.sep).join('/') : path.relative(dir, abs).split(path.sep).join('/')` so macOS `/tmp` -> `/private/tmp` symlinks produce exact root-relative paths matching `secret-allow.isAllowed(root, f)`; streams via `scanFileStream`.
3. **`scanInvocations(invocations, command)`:**
   - Checks `top = git(['rev-parse', '--show-toplevel'], dir)`: if `top.incomplete`, pushes `top.cause` to `causes`; sets `isRepo = top.ok ? true : top.incomplete ? null : false` (so a `rev-parse` timeout never misclassifies a valid repo as `isRepo === false`).
   - Collects findings/causes from each `scanDiffArgs(args, dir, { isRepo })` and `stagedByCommand(dir, staged, root, { isRepo })`, then runs the existing `secret-allow.isAllowed(root, f)` filter and `seenFindings` cross-source deduplication (`${root || dir}:${f.id}:${f.path}:${f.fingerprint || ''}`) over all merged findings.
4. **`incompleteReason(causes)`:** Four explicit advice branches (evaluated in order):
   - `/folder missing/` -> literal path advice.
   - `/temp space|no space left|disk quota|enospc|edquot|unwritable temp/i` -> free space in `os.tmpdir()` or set `TMPDIR`.
   - `/\bover \d+\s*MB\b|untracked files/` -> `"commit it in smaller parts"` (anchored so folder names containing `MB` cannot false-match).
   - Any other cause (timeouts, stderr buffer, I/O errors) -> existing retry / `git status` advice.

## Alternatives Considered

1. **Raise `MAX_BUFFER` (128–512 MB):** Rejected — still hits `ENOBUFS` above the cap, spikes V8 heap 3–5x, and leaves single-line regex inputs unbounded.
2. **Per-file `git diff --cached -- <file>`:** Rejected — fails on any single `> 16 MB` file and spawns `N` sequential git processes on large merges.
3. **Drop `--text` or skip binary extensions:** Rejected — weakens `.gitattributes -diff` coverage (`tests/commit-secret-and-rm-gates.test.js`) and leaves large text merges unfixed.
4. **Convert `scanStagedForCommit` to async:** Rejected — breaks synchronous `scripts/gates-engine.js` and 4 test suites.

## Accepted Trade-offs

1. **Unlinked temp FD up to `MAX_STREAM_BYTES = 256 MB`:** Uses temp storage only while `git diff` runs, unlinked immediately on POSIX (zero leftover secret files on `SIGKILL`). Containers with `< 32 MB` free `/tmp` fall back to the 16 MB in-memory path (`<= 16 MB` commits continue working; `> 16 MB` commits fail closed with temp-space advice).
2. **Hard 256 MB ceiling & adversarial findings memory:** Inputs `> 256 MB` fail closed. Clean diffs stay `O(1)` (~1 MB) memory; pathological files containing millions of unique secret matches grow `findings`/`seen` linearly up to `scanDeadline` (acceptable because any 1 non-allowed finding already blocks the commit).
3. **Windowed lines (`> 64 KiB`) fingerprint & overlap duplicates:** Normal lines (`<= 64 KiB`) match `lineFingerprint(text)` byte-for-byte. On lines strictly `> 64 KiB`, `lineFingerprint` hashes the 64 KiB window and a secret inside the 512-char overlap tail may match both adjacent windows (still blocked, never missed).
4. **No mid-write byte cap inside `spawnSync`:** Bounded by `statfsSync` pre-check (`32 MB` floor), `PER_CALL_MS = 10 s` timeout, POSIX immediate unlink, post-spawn `fstatSync`, and fail-closed `stderr` checks.

## Detailed Implementation Plan

All production edits live in `scripts/staged-secret-gate.js`:
1. Add `StringDecoder`, `MAX_STREAM_BYTES = 256 * 1024 * 1024`, `DEFAULT_MIN_TMP_FREE_BYTES = 32 * 1024 * 1024`, `CHUNK_SIZE = 256 * 1024`, `MAX_LINE_WINDOW = 64 * 1024`, `OVERLAP_CHARS = 512`, `STDERR_MAX_BUFFER = 1 * 1024 * 1024`.
2. Extract `matchLineText` and implement `createDiffLineScanner`.
3. Implement `scanDiffFd`, `scanFileStream`, and `scanDiffArgs` (with `LC_ALL: 'C'`, positional `readSync(..., offset)`, POSIX immediate unlink, `lstatSync`/`fstatSync` regular-file checks, and fail-closed error handling).
4. Replace `stagedByCommandLines` with `stagedByCommand(dir, args, root, opts)` (with `realpathSync` canonicalization), wire `scanInvocations` with tri-state `isRepo`, and update `incompleteReason`.
5. Keep all existing exports intact and additionally export `scanDiffArgs`, `createDiffLineScanner`, `scanFileStream`, `MAX_STREAM_BYTES`.

## Verification Plan

1. Add tests in `tests/staged-scan-worktree.test.js` covering:
   - Clean `> 17 MB` staged binary/merge commit passes `scanStagedForCommit` without `ENOBUFS`, logs/verifies scan completes well inside `20 s`, and leaves zero temp dirs behind.
   - `> 17 MB` staged merge commit with a fake AWS key (in a separate text file AND inside a newline-less `> 64 KiB` line straddling the window boundary) is denied without echoing the key.
   - `git add <18MB-file> && git commit` (including behind macOS symlinked `/private/tmp` worktree + `secret-allow` path parity) passes when clean and denies when a fake key sits past `16 MB`, and skips symlinks/non-regular files without hanging.
   - Fail-closed `ENOSPC` / mid-write `res.status = 128` (`size > 0` and `stderr: No space left on device`), `rev-parse` timeout (`isRepo: null`), and `stderr` `ENOBUFS` all refuse as `staged_scan_incomplete` with truthful causes.
   - Diff exceeding `maxStreamBytes` fails closed with `"smaller parts"`; low `minTmpFreeBytes` / unwritable `tmpRoot` falls back for `<= 16 MB` and surfaces `TMPDIR` advice on `> 16 MB`; folder names containing `MB` do not trigger `"smaller parts"`.
2. Run covering suites: `tests/staged-scan-worktree.test.js`, `tests/commit-secret-and-rm-gates.test.js`, `tests/unblock.test.js`, `tests/trust8-false-blocks.test.js` (false-block regression suite), `tests/design-review-gate.test.js`, `tests/test-suite-parity.test.js`, `tests/package-boundary.test.js`.
3. Validate with `scripts/egm-preflight.js` and `scripts/design-review-gate.js verify`.

## Files

- `scripts/staged-secret-gate.js`
- `tests/staged-scan-worktree.test.js`
- `docs/designs/2026-12-28-staged-secret-stream-7101.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/concepts_brief.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/comprehension.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/adversarial.md`
- `docs/designs/reviews/2026-12-28-staged-secret-stream-7101/readiness.md`
