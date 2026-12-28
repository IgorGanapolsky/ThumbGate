# TDD Gate Built-In Rule Pack (`TG-13`)

*   **Author:** Antigravity (`antigravity/tg-13-tdd-gate-pack`)
*   **Status:** Proposed
*   **Date:** 2026-12-28

--------------------------------------------------------------------------------

## Overview

ThumbGate currently enforces a post-edit verification rule in `scripts/sequence-guard.js` (blocking `git commit` or merge while edited files have no subsequent passing test run), but nothing prevents an AI coding agent from modifying production source files before writing or running a test first. This design adds `tdd-gate` as a built-in rule pack in `scripts/skill-packs.js` backed by a pre-action gate in `scripts/tdd-gate.js` and wired into `scripts/gate-check-core.js` and `bin/cli.js`.

## The Problem

1. **Late feedback:** Waiting until `git commit` to check test execution allows agents to rewrite multiple source files speculatively before verifying any test behavior.
2. **Missing built-in pack:** `scripts/skill-packs.js` ships built-in packs for Stripe, Railway, and Database safety, but lacks a built-in TDD ("red before green") rule pack.
3. **Red-test requirement:** In TDD, the *first* test run is expected to fail (red). A gate that only accepts passing tests (`tests_passed`) blocks red-before-green workflows; writing a test file or running a test runner (even if it fails) must satisfy the prerequisite.

## Goals

*   Provide `tdd-gate` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) with triggers, concise rules, and `packTemplate`, discoverable via `listSkillPacks()`, `getSkillPack('tdd-gate')`, and `matchSkillPacks()`.
*   Block source-file edits (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`) when `tdd-gate` is active and no test file has been written/edited or test command run in the current `(session, repo)` scope.
*   Always allow edits to test files, documentation, configuration, and lock/build metadata, and record allowed test-file edits as satisfying the prerequisite.
*   Record test-runner `Bash` invocations (including failing runs in `PostToolUseFailure`) per `(session, repo)` so red-before-green workflows pass naturally.
*   Keep `tdd-gate` zero-regression by default: inactive unless enabled via `THUMBGATE_TDD_GATE`, `THUMBGATE_HARD_BLOCK_GATES`, or repo-scoped pack installation (`installSkillPackRules('tdd-gate', { cwd })`).

## Non-Goals

*   Do not parse ASTs or enforce per-function coverage thresholds before allowing edits.
*   Do not enable blocking by default across repositories that have not opted into `tdd-gate`.
*   Do not modify `config/design-review-policy.json` or `scripts/design-review-gate.js`.

## Critical User Journeys (CUJs)

### CUJ 1: Agent edits a source file without writing or running a test first

*   **Given**: `tdd-gate` is enabled for the repo or via `THUMBGATE_TDD_GATE=1` (or `THUMBGATE_HARD_BLOCK_GATES=tdd-gate`), and no test has been edited or run in this `(session, repo)`.
*   **When**: The agent invokes `Edit` or `Write` (or `apply_patch`) on `src/billing.js`.
*   **Then**: `evaluateGateCheck` returns `decision: 'block'` / `permissionDecision: 'deny'` naming `[GATE:tdd-gate]` and instructing the agent to write or run a test first.

### CUJ 2: Red-before-green workflow succeeds

*   **Given**: `tdd-gate` is enabled for the repo/session.
*   **When**: The agent creates or edits `tests/billing.test.js` (or runs `node --test tests/billing.test.js`, even if the test fails red), and then edits `src/billing.js`.
*   **Then**: The test edit/run is allowed and recorded for `(session, repo)`, and the subsequent edit to `src/billing.js` is allowed.

### CUJ 3: Cross-repo and cross-session isolation

*   **Given**: A test was edited in `repo-a` during `session-1`.
*   **When**: The agent attempts to edit `src/app.js` in `repo-b` (or in `session-2` of `repo-a`) where no test was written/run.
*   **Then**: The edit in `repo-b` (or `session-2`) is blocked by `tdd-gate`.

### CUJ 4: Warn mode and owner override

*   **Given**: `THUMBGATE_TDD_GATE=warn` is set, OR the owner ran `thumbgate unblock tdd-gate` (`overriddenByOwner('tdd-gate')`).
*   **When**: The agent edits a source file before any test is written or run.
*   **Then**: In warn mode, `evaluateGateCheck` allows the call with a `ThumbGate warning (tdd-gate, not blocked)` note. Under an owner override or `THUMBGATE_HOTFIX_BYPASS=1`, `tdd-gate` does not block.

## Technical Plan (Proposed Design)

### Architecture & Data Flow

```text
PreToolUse (evaluateGateCheckInner in scripts/gate-check-core.js)
  ├─ 1. Hard floor & hotfix bypass check (THUMBGATE_HOTFIX_BYPASS=1 exits before tdd-gate)
  ├─ 2. Resolve TDD gate activation:
  │      - THUMBGATE_TDD_GATE=0|off -> inactive
  │      - THUMBGATE_TDD_GATE=1|enforce|block or gateBlocks('tdd-gate', env) -> block
  │      - THUMBGATE_TDD_GATE=warn -> warn
  │      - <repoRoot>/.thumbgate/skill-packs/tdd-gate.json present -> mode from file (default 'block')
  ├─ 3. If tool is Edit/Write/MultiEdit/NotebookEdit (or patchedEdits from apply_patch):
  │      - Classify file path:
  │        * test file -> ALLOW (defer recording until gatesEngine passes!)
  │        * non-source (docs/md/config/json/yaml/changeset/dotfiles) -> ALLOW
  │        * source file -> check session+repo state:
  │            if testWrittenAt > 0 || testRunAt > 0 -> ALLOW
  │            else -> DENY (or WARN in warn mode)
  ├─ 4. Run gatesEngine.runAsync(input, ...)
  └─ 5. If final engine decision is not block/deny:
         - If Edit/Write on test file -> recordTddTestEdit({ sessionId, repoKey, filePath })
         - If Bash test-runner command -> recordTddTestRun({ sessionId, repoKey, command })

PostToolUse / PostToolUseFailure (observeToolResult in bin/cli.js)
  └─ Best-effort: if Bash command is a test runner -> recordTddTestRun({ sessionId, repoKey, command })
```

### Key Design Choices

1. **Path Classification (`classifyTargetPath`)**:
   - **Test files:** matches `/(^|\/)(tests?|__tests__|spec|specs|e2e|integration)\//i`, `/\.(test|spec|e2e|integration)\.[a-z0-9]+$/i`, `/_test\.(go|py|rs|rb|ts|js|mjs|cjs)$/i`, `/(^|\/)test_[^/]+\.py$/i`, or `/(^|\/)[^/]+(?:Test|Tests|Spec)\.(java|kt|cs|swift)$/i`.
   - **Non-source files:** markdown/docs (`docs/`, `.md`, `.mdx`, `.txt`, `.rst`), config/data (`.json`, `.yaml`, `.yml`, `.toml`, `.ini`, `.lock`, `.env*`, `.changeset/`, `.github/`, `.claude/`, `.cursor/`, `.thumbgate/`, `Dockerfile*`, `Makefile`, `LICENSE*`).
   - **Source files:** any recognized code file extension (`.js`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.jsx`, `.py`, `.go`, `.rs`, `.java`, `.kt`, `.rb`, `.php`, `.c`, `.cc`, `.cpp`, `.h`, `.hpp`, `.cs`, `.swift`, `.sh`, `.bash`, `.zsh`, `.sql`) not matched as a test or non-source path. Unknown non-code asset extensions (images, `.css`, `.svg`) are not blocked.
   - **Path normalization & `apply_patch`:** `gate-check-core.js` already provides `patchedEdits(input)` to expand `apply_patch` into individual `Edit` entries; `tdd-gate` evaluates every target path in `patchedEdits(input)` so multi-file `apply_patch` cannot smuggle an un-tested source edit alongside a non-source edit. (If `apply_patch` edits *both* a test file and a source file in the same patch, the test file path in the same patch satisfies the red-test requirement only if present in the patch—or better, evaluate test paths in the patch first? To stay strictly "test written or run before source edit", a patch touching only source files blocks, whereas a patch touching a test file + source file can allow or require separate test edit first; we require a test file edit or test run *prior* to the source edit, or a test file earlier in the same `apply_patch`.)

2. **Test-Runner Command Detection (`isTestRunnerCommand`)**:
   - Inspects shell command segments (split on `&&`, `||`, `;`, `|`, `\n`, stripping leading `env VAR=...`, `sudo`, `command`, `cd ...` prefixes) for recognized test runners:
     `node --test`, `npm test`, `npm t`, `npm run test[:...]`, `pnpm test`, `pnpm run test[:...]`, `yarn test`, `bun test`, `pytest`, `python[3] -m pytest|unittest`, `vitest`, `npx vitest`, `jest`, `npx jest`, `mocha`, `ava`, `cargo test`, `go test`, `rspec`, `phpunit`, `mvn test`, `gradle test`, `dotnet test`.
   - Must match at command position (not inside `echo "npm test"` or `grep "pytest"`).

3. **State Storage & Keying**:
   - Uses `session-key.js`'s `resolveSessionKey(input, { env })` and repo root resolution (git root lookup matching `sequence-guard.js`'s `resolveRepoKey` logic, without triggering git subprocesses).
   - Stores state in `path.join(stateDir, 'tdd-gate-state.json')` where `stateDir` respects `env.THUMBGATE_TDD_STATE_PATH`, `env.THUMBGATE_STATE_DIR`, or `os.homedir()/.thumbgate/state`.
   - Bounded to max 100 entries (evicting oldest `updatedAt` entries) and uses atomic temp-file + rename writes so concurrent hook calls do not corrupt JSON.

4. **Skill Pack Integration (`scripts/skill-packs.js`)**:
   - Adds `tdd-gate` entry to `BUILTIN_PACKS` with `name: 'tdd-gate'`, `triggers`, `rules`, `packTemplate`, and `gateId: 'tdd-gate'`.
   - Updates `installSkillPackRules(name, options = {})` so when `name === 'tdd-gate'` and `options.cwd` is supplied, it also writes `<options.cwd>/.thumbgate/skill-packs/tdd-gate.json` (mode `'block'`, `installedAt`) in addition to registering prevention rules in contextfs. Calling `installSkillPackRules('tdd-gate')` without `options.cwd` keeps existing tests side-effect-free on the repository working tree.

## Alternatives Considered

### Alternative A: Implement TDD gate inside `scripts/sequence-guard.js`

*   **Pros:** Reuses `sequence-state.json`.
*   **Cons:** `sequence-guard.js` tracks repo-wide `dirty` flags globally per repo (not per session) and runs unconditionally inside `gatesEngine.runAsyncCore`, making opt-in mode, `apply_patch` decomposition, and `gateBlocks` / `overriddenByOwner` integration awkward.
*   **Reason for Rejection:** Rejected by author: a dedicated `scripts/tdd-gate.js` wired cleanly in `scripts/gate-check-core.js` mirrors `token-shunt-honesty.js` and `third-author-governance.js`, keeps session+repo state isolated, and decouples opt-in TDD enforcement from commit-time sequence guards.

### Alternative B: Advisory-only rule pack in `scripts/skill-packs.js` without PreToolUse blocking

*   **Pros:** Zero changes to `gate-check-core.js`.
*   **Cons:** Fails the `TG-13` requirement ("block source edits with no test written/run first") and reduces the gate to non-enforced prompt text.
*   **Reason for Rejection:** Rejected by author: ThumbGate's core value proposition is deterministic PreToolUse enforcement, not advisory reminders alone.

## Non-Functional Requirements

*   **Performance & Latency:** Zero subprocess spawns (`git` or `node`) inside `tdd-gate.js` (`fs.existsSync` directory walk for `.git` + single small JSON state read/write, <2ms).
*   **Security & Privacy:** Never records file contents or env vars in `tdd-gate-state.json`—only normalized repo path hash/key, session key, timestamps, and basename/relative test path.
*   **Rollout & Rollback:** Off by default unless opted in via env or repo pack install; instant rollback via `THUMBGATE_TDD_GATE=0` or `thumbgate unblock tdd-gate`.

## Files

Create or modify exactly these files:

1.  `scripts/tdd-gate.js` (Create): Core TDD state store, path/command classifiers, opt-in mode resolver, and `evaluateTddPreToolUse` / `recordTddToolResult` / `enableTddGate` / `disableTddGate`.
2.  `scripts/skill-packs.js` (Modify): Add `tdd-gate` to `BUILTIN_PACKS` and wire repo-local activation marker in `installSkillPackRules` when `options.cwd` is supplied.
3.  `scripts/gate-check-core.js` (Modify): Wire `tdd-gate` evaluation (respecting `THUMBGATE_HOTFIX_BYPASS`, `overriddenByOwner`, and `apply_patch` decomposition) and post-check recording of allowed test edits / test runner commands inside `evaluateGateCheckInner`.
4.  `bin/cli.js` (Modify): Call `tdd-gate.recordTddToolResult(input)` inside `observeToolResult()` so `PostToolUse` and `PostToolUseFailure` test runs unlock source edits.
5.  `tests/tdd-gate.test.js` (Create): Unit and integration tests covering rule pack discovery/installation, path/command classification, blocking before test, red-test unblocking, session/repo isolation, warn/override/hotfix bypass, `gate-check-core`, and `observeToolResult`.
6.  `.changeset/tg-13-tdd-gate-pack.md` (Create): Patch changeset for `thumbgate`.

## Detailed Implementation Plan

### 1. `scripts/tdd-gate.js` (Create)

- `classifyTargetPath(filePath, repoRoot)`: returns `'test' | 'non-source' | 'source'`.
- `isTestRunnerCommand(command)`: returns boolean for command-position test runner invocations.
- `resolveTddMode({ cwd, env, gatesEngine })`: returns `'off' | 'warn' | 'block'`.
  - Checks `env.THUMBGATE_TDD_GATE` (`0`/`false`/`off` -> `'off'`, `warn` -> `'warn'`, `1`/`true`/`block`/`enforce` -> `'block'`).
  - Checks `gatesEngine.overriddenByOwner('tdd-gate')` -> if overridden, returns `'warn'` (or `'off'` if disabled).
  - Checks `gatesEngine.gateBlocks('tdd-gate', env)` (only if `THUMBGATE_HARD_BLOCK_GATES` explicitly opts into `tdd-gate`/`tdd-*`, avoiding `isStrictEnforcement` turning TDD on unexpectedly when not installed—Wait: if the pack is installed OR `THUMBGATE_HARD_BLOCK_GATES` includes `tdd-gate`, it activates!).
  - Checks `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json` -> returns `parsed.mode || 'block'`.
- `evaluateTddPreToolUse({ toolName, toolInput, cwd, sessionId, env, gatesEngine })`:
  - Returns `{ ok: true, mode, recorded? }` or `{ ok: false, mode: 'block' | 'warn', gate: 'tdd-gate', filePath, reason }`.
- `recordTddToolResult(input, { env } = {})`:
  - Inspects `PostToolUse` / `PostToolUseFailure` `Bash` payloads (and `Edit`/`Write` if called) and records test runs or test writes in `tdd-gate-state.json`.

### 2. `scripts/skill-packs.js` (Modify)

- Add `'tdd-gate'` entry to `BUILTIN_PACKS`.
- In `installSkillPackRules(name, options = {})`, when `name === 'tdd-gate'` and `options.cwd`, call `require('./tdd-gate').enableTddGate({ cwd: options.cwd, mode: options.mode || 'block' })`.

### 3. `scripts/gate-check-core.js` (Modify)

- Inside `evaluateGateCheckInner(input, options)` *after* `THUMBGATE_HOTFIX_BYPASS === '1'` early return:
  - Resolve `sessionId = require('./session-key').resolveSessionKey(input, { env })`.
  - Evaluate `tdd-gate` across `patchedEdits(input)`:
    - If `mode === 'block'` and any edit in `patchedEdits(input)` fails (without a preceding test file edit in the same patch or prior recorded test write/run), return `denyOutput('[GATE:tdd-gate] ' + res.reason)`.
    - If `mode === 'warn'` and fails, push warning onto `warnings` and call `gatesEngine.recordWarnOnlyFire('tdd-gate')`.
  - After `gatesEngine.runAsync(...)` returns a non-blocking decision:
    - If `tdd-gate` is active (or even passively? Only when active or always? Recording test edits/runs only when `mode !== 'off'` avoids writing state files when `tdd-gate` is unused, OR recording whenever `mode !== 'off'` keeps unused repos clean!). Yes: only record in `gate-check-core.js` when `mode !== 'off'` (and in `observeToolResult` when `mode !== 'off'`) so normal repos never get extra state writes!

### 4. `bin/cli.js` (Modify)

- In `observeToolResult()`, add best-effort `try { require(path.join(PKG_ROOT, 'scripts', 'tdd-gate')).recordTddToolResult(input); } catch (_) { /* best-effort */ }`.

### 5. `tests/tdd-gate.test.js` (Create)

- Test `BUILTIN_PACKS['tdd-gate']`, `getSkillPack`, `listSkillPacks`, `matchSkillPacks`, `installSkillPackRules`.
- Test `classifyTargetPath` across JS/TS/Python/Go/Rust/Java/docs/config/dotfiles.
- Test `isTestRunnerCommand` (positive and negative cases including `echo "npm test"`).
- Test `evaluateGateCheck` end-to-end:
  - Inactive by default (no regressions).
  - Active via `THUMBGATE_TDD_GATE=1`, `THUMBGATE_HARD_BLOCK_GATES=tdd-gate`, and `installSkillPackRules('tdd-gate', { cwd })`.
  - Blocks `Edit`/`Write`/`apply_patch` on `src/app.js` before test; allows after `tests/app.test.js` write OR after `Bash` `node --test` (including failing `PostToolUseFailure` via `recordTddToolResult`).
  - Enforces `(session, repo)` isolation.
  - Respects `THUMBGATE_TDD_GATE=warn`, `THUMBGATE_TDD_GATE=0`, `THUMBGATE_HOTFIX_BYPASS=1`, and `overriddenByOwner('tdd-gate')`.

### Verification Plan

*   **Unit & Integration Tests:** `node --test tests/tdd-gate.test.js tests/metaclaw-features.test.js tests/gate-check-core.test.js` (plus any covering gate tests).
*   **Changeset Gate:** `node scripts/changeset-check.js --base origin/main`
*   **Design Review Gate:** `node scripts/design-review-gate.js check --base origin/main`

--------------------------------------------------------------------------------

*Drafted with EGM*
