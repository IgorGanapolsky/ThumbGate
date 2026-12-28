# TDD Gate Built-In Rule Pack (`TG-13`)

*   **Author:** Antigravity (`antigravity/tg-13-tdd-gate-pack`)
*   **Status:** Proposed
*   **Date:** 2026-12-28

--------------------------------------------------------------------------------

## Overview

`TG-13` is ThumbGate's Task Board item for Superpowers idea #3: shipping a Test-Driven Development ("red before green") gate as a built-in rule pack.

ThumbGate currently enforces post-edit test verification only at commit/merge time via `scripts/sequence-guard.js`, which blocks `git commit` or merge when modified files lack a subsequent passing test run (`tests_passed`). Nothing currently stops an AI coding agent from editing production source files before writing or running a test first. This design adds `tdd-gate` as a built-in rule pack in `scripts/skill-packs.js`, backed by a pre-action gate module `scripts/tdd-gate.js`, wired into `scripts/gate-check-core.js`, `scripts/gates-engine.js`, and `bin/cli.js`.

## The Problem

1. **Late feedback:** Waiting until `git commit` to check test execution allows agents to rewrite multiple source files speculatively before verifying any test behavior.
2. **Missing built-in pack:** `scripts/skill-packs.js` ships built-in packs (`BUILTIN_PACKS`) for Stripe, Railway, and Database safety, but lacks a built-in TDD ("red before green") rule pack.
3. **Red-test requirement:** In TDD, the *first* test run is expected to fail (red). A gate that only accepts passing tests (`tests_passed`) blocks red-before-green workflows; writing a test file or running a test runner (even if it fails) must satisfy the prerequisite.

## Goals

*   Provide `tdd-gate` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) with explicit triggers, rules, `packTemplate`, and `gateId: 'tdd-gate'`, discoverable via `listSkillPacks()`, `getSkillPack('tdd-gate')`, and `matchSkillPacks()`.
*   Block production source-file edits (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`) when `tdd-gate` is active and no test code file has been written/edited or test runner command executed in the current `(session, repo)` scope.
*   Always allow edits to test code files, documentation, configuration, and non-code assets; record allowed test code edits (and executed test runner commands, including failing red-phase runs) per `(session, repo)`.
*   Keep `tdd-gate` zero-regression by default: inactive unless opted in via `THUMBGATE_TDD_GATE`, `THUMBGATE_HARD_BLOCK_GATES`, or repo-scoped pack installation (`installSkillPackRules('tdd-gate', { cwd })`).
*   Protect `tdd-gate` configuration markers and session state from agent tampering via self-protection rules in `scripts/gates-engine.js`.

## Non-Goals

*   Do not parse ASTs or enforce per-function coverage thresholds before allowing edits.
*   Do not enable blocking by default across repositories that have not opted into `tdd-gate` (including global strict-mode / `THUMBGATE_GOVERNANCE_MODE=live` sessions).
*   Do not modify `config/design-review-policy.json` or `scripts/design-review-gate.js`.

## Glossary of Existing Subsystems Referenced

*   **`gatesEngine` (`scripts/gates-engine.js`):** ThumbGate's core PreToolUse rule engine. Exposes `runAsyncCore` / `runAsync`, `runHardFloor` (synchronous unconditional checks for secrets, canary files, catastrophic commands, and self-protection paths that cannot be bypassed), and `overriddenByOwner(gateId)` (checks time-boxed owner overrides minted by `thumbgate unblock <gateId>`).
*   **`evaluateGateCheck` & `evaluateGateCheckInner` (`scripts/gate-check-core.js`):** The main `thumbgate gate-check` pipeline. `evaluateGateCheckInner` evaluates pre-tool checks (`token-shunt-honesty.js` for untargeted large reads, `third-author-governance.js` for copyleft license checks), handles `THUMBGATE_HOTFIX_BYPASS=1` (via `runHardFloor`), decomposes `apply_patch` via `patchedEdits(input)`, runs `gatesEngine.runAsync`, and applies warn/context budgets. `evaluateGateCheck` wraps the inner result with `withBaseline` (`security-baseline.js`), `strictWarningsAsk`, `forCodex`, and `withPersonOverrides`, producing final JSON verdicts (`denyOutput` sets `decision: 'block'` and `permissionDecision: 'deny'`).
*   **`contextfs` (`scripts/contextfs.js`):** ThumbGate's local structured context store; `registerPreventionRules` persists installed skill-pack rule documents under its `rules` namespace.
*   **`THUMBGATE_HARD_BLOCK_GATES`:** Comma-separated list of gate IDs or prefix wildcards (e.g. `tdd-gate` or `tdd-*`) that an operator explicitly promotes to blocking mode.
*   **`changeset-check.js` & `design-review-gate.js`:** CI check scripts verifying `.changeset/*.md` entries for release-relevant changes and Elephant-Goldfish design stamps for changes touching protected paths.

## Critical User Journeys (CUJs)

### CUJ 1: Agent edits a source file without writing or running a test first

*   **Given**: `tdd-gate` is enabled for the repo (`installSkillPackRules('tdd-gate', { cwd })`), via `THUMBGATE_TDD_GATE=1`, or via `THUMBGATE_HARD_BLOCK_GATES=tdd-gate`, and no test has been edited or run in this `(session, repo)`.
*   **When**: The agent invokes `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, or `apply_patch` on `src/billing.js`.
*   **Then**: `evaluateGateCheck` returns `decision: 'block'` / `permissionDecision: 'deny'` naming `[GATE:tdd-gate]` and instructing the agent to write or run a test first.

### CUJ 2: Red-before-green workflow succeeds

*   **Given**: `tdd-gate` is enabled for the `(session, repo)`.
*   **When**: The agent creates or edits `tests/billing.test.js` (and the tool call is not blocked or held for `ask`), OR executes `node --test tests/billing.test.js` (reported via `PostToolUse` or `PostToolUseFailure` in `observeToolResult`, even if the test fails red), and then edits `src/billing.js`.
*   **Then**: The test edit or test run is recorded for `(session, repo)`, and the subsequent edit to `src/billing.js` is allowed.

### CUJ 3: Cross-repo and cross-session isolation

*   **Given**: A test was edited in `repo-a` during `session-1`.
*   **When**: The agent attempts to edit `/path/to/repo-b/src/app.js` (even if invoked from `repo-a`'s `cwd`) or edits `repo-a/src/app.js` in `session-2` where no test was written or run.
*   **Then**: `tdd-gate` resolves `repoRoot` from the target file path, sees no test recorded for `(session, repo-b)` or `(session-2, repo-a)`, and blocks the edit.

### CUJ 4: Warn mode, owner override, and hotfix bypass

*   **Given**: `THUMBGATE_TDD_GATE=warn` is set, OR the owner ran `thumbgate unblock tdd-gate` (`overriddenByOwner('tdd-gate') === true`), OR `THUMBGATE_HOTFIX_BYPASS=1` is set.
*   **When**: The agent edits a source file before any test is written or run.
*   **Then**: Under `warn` mode or `overriddenByOwner('tdd-gate')`, `evaluateGateCheck` allows the call with a `ThumbGate warning (tdd-gate, not blocked)` note. Under `THUMBGATE_TDD_GATE=0` or `THUMBGATE_HOTFIX_BYPASS=1`, `tdd-gate` does not warn or block.

## Technical Plan (Proposed Design)

### Architecture & Data Flow

```text
PreToolUse (scripts/gate-check-core.js)
  1. evaluateGateCheckInner:
     - Hard floor + hotfix bypass: if THUMBGATE_HOTFIX_BYPASS=1 -> runHardFloor() and return early.
     - Run token-shunt, third-author, and gatesEngine.runAsync(input) FIRST so unconditional hard
       floors (secrets, canary files, self-protection, sequence-guard) never get masked by tdd-gate.
     - If gatesEngine.runAsync already returned decision === 'block' / permissionDecision === 'deny',
       keep that verdict unchanged.
     - Otherwise, for Edit/Write/MultiEdit/NotebookEdit/apply_patch (canonicalized & expanded via
       patchedEdits(input)):
         * Resolve per-target repoRoot and sessionId = resolveSessionKey(input, { env }).
         * Resolve mode via resolveTddMode({ repoRoot, env, gatesEngine }).
         * If mode !== 'off' and any target path classifies as 'source' without prior test
           edit/run in (sessionId, repoRoot):
             - mode === 'block' -> return denyOutput('[GATE:tdd-gate] ...')
             - mode === 'warn'  -> attach warning via withWarnings + recordWarnOnlyFire('tdd-gate')
  2. evaluateGateCheck (outer wrapper after withBaseline, strictWarningsAsk, forCodex, withPersonOverrides):
     - Only if final verdict is NOT block/deny/ask:
       For each edit in patchedEdits(input) where resolveTddMode({ repoRoot, env, gatesEngine }) !== 'off'
       and classifyTargetPath(filePath, repoRoot) === 'test':
         * Call recordTddTestEdit({ sessionId, repoRoot, filePath, env }).

PostToolUse / PostToolUseFailure (observeToolResult in bin/cli.js)
  - Best-effort: call recordTddToolResult(input, { env }):
     * Canonicalize toolName & extract Bash command (or Edit/Write/NotebookEdit test path).
     * Resolve repoRoot from Bash `cd`/`git -C` or input.cwd/process.cwd() (or file path for edit tools).
     * If resolveTddMode({ repoRoot, env }) !== 'off':
         - If Bash and isTestRunnerCommand(command) -> recordTddTestRun({ sessionId, repoRoot, command, env }).
         - If Edit/Write/MultiEdit/NotebookEdit and test file -> recordTddTestEdit({ sessionId, repoRoot, filePath, env }).
```

### Key Design Choices

1. **Activation & Override Precedence (`resolveTddMode`)**:
   - Explicitly avoid `gatesEngine.gateBlocks('tdd-gate', env)` because `gateBlocks()` returns `true` whenever `THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live` is set globally, which would silently force TDD blocking on repositories that never opted in.
   - Exact precedence order:
     1. Explicit off: if `env.THUMBGATE_TDD_GATE` matches `/^(0|false|off)$/i` -> `'off'`.
     2. Determine base mode:
        - If `env.THUMBGATE_TDD_GATE` matches `/^(1|true|block|enforce)$/i` -> `'block'`.
        - Else if `env.THUMBGATE_TDD_GATE` matches `/^warn$/i` -> `'warn'`.
        - Else if `hasHardBlockOptIn('tdd-gate', env)` (comma-separated token in `env.THUMBGATE_HARD_BLOCK_GATES` equals `'tdd-gate'` or `<prefix>*` matching `'tdd-gate'`) -> `'block'`.
        - Else if `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json` exists -> read JSON `mode` (`'warn'` or `'block'`; defaults/falls back fail-closed to `'block'` if unreadable or malformed).
        - Else -> `'off'`.
     3. Owner override check: if base mode is `'block'` and `gatesEngine && typeof gatesEngine.overriddenByOwner === 'function' && gatesEngine.overriddenByOwner('tdd-gate')`, return `'warn'`.

2. **Path Classification (`classifyTargetPath(filePath, repoRoot)`)**:
   - Convert `filePath` to a repo-relative POSIX path (`path.relative(repoRoot, absPath)` when inside `repoRoot`, otherwise normalized basename/path) **before** running directory patterns, so a workspace located under `/tmp/tests/project/` does not misclassify `src/app.js` as `'test'`.
   - **Check `non-source` BEFORE `test`:**
     - `non-source` matches documentation and configuration paths/extensions: `.md`, `.mdx`, `.txt`, `.rst`, `.adoc`, `.json`, `.yaml`, `.yml`, `.toml`, `.ini`, `.lock`, `.env*`, `.changeset/`, `.github/`, `.claude/`, `.cursor/`, `.thumbgate/`, `docs/`, `Dockerfile*`, `Makefile`, `LICENSE*`.
     - Note: editing `tests/README.md` or `tests/fixtures/sample.json` classifies as `'non-source'` (allowed, and does **not** count as writing a test!).
   - **Check `test` next (must also have a recognized code extension):**
     - Directories: `(?:^|\/)(?:tests?|__tests__|spec|specs|e2e|integration)\/` combined with a code extension, OR
     - Filename patterns: `\.(?:test|spec|e2e|integration)\.[a-z0-9]+$/i`, `_test\.(?:go|py|rs|rb|ts|js|mjs|cjs)$/i`, `(?:^|\/)test_[^/]+\.py$/i`, `(?:^|\/)[^/]+(?:Test|Tests|Spec)\.(?:java|kt|cs|swift)$/i`.
   - **Check `source`:**
     - Recognized code extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.jsx`, `.py`, `.go`, `.rs`, `.java`, `.kt`, `.rb`, `.php`, `.c`, `.cc`, `.cpp`, `.h`, `.hpp`, `.cs`, `.swift`, `.sh`, `.bash`, `.zsh`, `.sql`) not classified as `non-source` or `test`.
     - Non-code asset extensions (`.css`, `.svg`, `.png`, `.jpg`, etc.) return `'non-source'`.
   - **`apply_patch` rule:** Every edit emitted by `patchedEdits(input)` must satisfy `tdd-gate`. If any entry in an `apply_patch` call is `'source'` and no prior test edit or test run has already been recorded for `(sessionId, repoRoot)`, the `apply_patch` is blocked (even if the patch also includes a test file—write or run the test first, then edit source).
   - **Tool & field canonicalization:** Extract `file_path || path || filePath || target_path || notebook_path`, and canonicalize edit tool names (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `WriteFile`, `edit_file`, `write_file`).

3. **Test-Runner Command Detection (`isTestRunnerCommand(command)`)**:
   - Split multi-statement shell commands on `&&`, `||`, `;`, `|`, `\n`.
   - For each segment, strip leading `cd <dir>`, `sudo`, `command`, `time`, `nohup`, `env VAR=val`, and POSIX inline env assignments (`[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)`).
   - Match command-position runners (`npx`/`pnpx`/`bunx` optional prefix):
     `node --test`, `npm test`, `npm t`, `npm run test(?::[\w:-]+)?`, `pnpm test`, `pnpm run test(?::[\w:-]+)?`, `yarn test`, `bun test`, `pytest`, `python3? -m (?:pytest|unittest)`, `vitest`, `jest`, `mocha`, `ava`, `cargo test`, `go test`, `rspec`, `phpunit`, `mvn test`, `gradle test`, `dotnet test`.
   - Never triggers on strings inside arguments like `echo "npm test"` or `grep pytest`.
   - Recorded exclusively in `PostToolUse` / `PostToolUseFailure` (`observeToolResult`) so commands rejected by `security-baseline.js` or an `ask` prompt never unlock source edits.

4. **State Storage, Locking & Repo/Session Isolation**:
   - Session ID resolved identically in both `gate-check-core.js` and `observeToolResult()` via `require('./session-key').resolveSessionKey(input, { env })`.
   - Repo root resolved per edit target path (or `cd`/`git -C` for `Bash`, falling back to `input.cwd || process.cwd()`) by walking up to `.git` without spawning `git`, falling back to the resolved base directory if no `.git` exists.
   - State path: `env.THUMBGATE_TDD_STATE_PATH` or `path.join(stateDir, 'tdd-gate-state.json')` where `stateDir` matches `sequence-guard.js` (`THUMBGATE_STATE_DIR`, `XDG_STATE_HOME/thumbgate`, `CODEX_SANDBOX` tmpdir, or `HOME/.thumbgate`).
   - State JSON keyed by `${sessionId}::${repoRoot}` storing `{ testWrittenAt, testFile, testRunAt, testCommand, updatedAt }`, bounded to 100 entries (evicting oldest `updatedAt`).
   - Writes acquire an exclusive lockfile (`<statePath>.lock` via `O_CREAT | O_EXCL` with stale-lock >5s cleanup) and write via temp-file + `renameSync` so parallel tool calls do not lose updates.

5. **Built-in Rule Pack (`scripts/skill-packs.js`)**:
   - Add `'tdd-gate'` to `BUILTIN_PACKS`:
     - `name`: `'tdd-gate'`
     - `gateId`: `'tdd-gate'`
     - `description`: `'Enforce red-before-green TDD: block production source edits when no test has been written or run first in the session.'`
     - `triggers`: `['tdd', 'test-driven', 'red before green', 'test first', 'unit test', 'failing test', 'source edit']`
     - `rules`:
       1. `'NEVER edit or create production source files before writing or running a test in the active session and repo (red before green).'`
       2. `'ALWAYS write a test file edit or run a recognized test runner (including a failing red test run) before modifying source code.'`
       3. `'ALWAYS permit edits to test files, documentation, and configuration so tests can be written first.'`
     - `packTemplate`: `{ namespaces: ['memoryError', 'memoryLearning', 'rules'], maxItems: 6, maxChars: 5000, queryPrefix: 'tdd test-driven red before green unit test test-first' }`
   - Preserve `gateId: p.gateId || null` in `listSkillPacks()` when present (only omit or keep `undefined`/`null` clean? Wait: check existing tests in `tests/metaclaw-features.test.js`—if existing tests only check `p.ruleCount > 0`, adding `gateId: p.gateId || null` or `...(p.gateId ? { gateId: p.gateId } : {})` is 100% backward-compatible!).
   - In `installSkillPackRules(name, options = {})`, when `name === 'tdd-gate'` and `options.cwd` is provided, call `require('./tdd-gate').enableTddGate({ cwd: options.cwd, mode: options.mode || 'block' })` (which normalizes `options.cwd` to `repoRoot` and writes `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json`).

6. **Self-Protection (`scripts/gates-engine.js`)**:
   - Extend `LEARNED_RULE_STORE_FILE` (used by `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, and `isSelfProtectConfigPath`) to include `skill-packs\/[^/\s'";|]+\.json` and `tdd-gate-state\.json(?:\.lock)?` so agents cannot disable `.thumbgate/skill-packs/tdd-gate.json` or forge `tdd-gate-state.json` via `Edit`, `Write`, or `Bash`.

## Alternatives Considered

### Alternative A: Implement TDD gate inside `scripts/sequence-guard.js`

*   **Pros:** Reuses `sequence-state.json`.
*   **Cons:** `sequence-guard.js` tracks repo-wide `dirty` flags globally per repo (not per session) and runs unconditionally inside `gatesEngine.runAsyncCore`, making opt-in mode, `apply_patch` decomposition, and `overriddenByOwner` / `THUMBGATE_TDD_GATE` integration awkward.
*   **Reason for Rejection:** Rejected by author: a dedicated `scripts/tdd-gate.js` wired cleanly in `scripts/gate-check-core.js` keeps session+repo state isolated and decouples opt-in TDD enforcement from commit-time sequence guards.

### Alternative B: Place TDD gate inside `scripts/gates-engine.js` (`runAsyncCore`)

*   **Pros:** Covers callers that invoke `gates-engine.js` directly without `gate-check-core.js`.
*   **Cons:** `apply_patch` decomposition (`patchedEdits(input)`), `token-shunt-honesty.js`, `third-author-governance.js`, `security-baseline.js`, and `withPersonOverrides` all live in `scripts/gate-check-core.js`, and `thumbgate gate-check` (the PreToolUse CLI hook entry point) routes through `gate-check-core.js`. Placing it in `gates-engine.js` would require duplicating `patchedEdits` decomposition and splitting pre-action check ordering across both files.
*   **Reason for Rejection:** Rejected by author: `gate-check-core.js` is the single PreToolUse entry point with `patchedEdits` decomposition and post-baseline verdict checking, matching `token-shunt-honesty.js` and `third-author-governance.js`.

### Alternative C: Advisory-only rule pack in `scripts/skill-packs.js` without PreToolUse blocking

*   **Pros:** Zero changes to `gate-check-core.js`.
*   **Cons:** Fails the `TG-13` requirement ("block source edits with no test written/run first") and reduces the gate to non-enforced prompt text.
*   **Reason for Rejection:** Rejected by author: ThumbGate's core value proposition is deterministic PreToolUse enforcement, not advisory reminders alone.

## Risks & Mitigations

*   **Self-protection bypass / state forgery:** An agent could try to edit `.thumbgate/skill-packs/tdd-gate.json` or `tdd-gate-state.json` directly because `.thumbgate/` is normally classified as `non-source` by `tdd-gate`.
    *   *Mitigation:* Add `.thumbgate/skill-packs/*.json` and `tdd-gate-state.json(.lock)` to `SELF_PROTECT_CONFIG_TARGET_PATTERN` and `SELF_PROTECT_CONFIG_COMMAND_PATTERN` in `scripts/gates-engine.js`.
*   **Concurrent hook writes:** Parallel tool calls (`Edit` + `Bash` or multi-agent hooks) reading and writing `tdd-gate-state.json` concurrently could lose updates.
    *   *Mitigation:* Acquire an `O_CREAT | O_EXCL` lockfile with stale-lock (>5s) recovery and write via temp-file + atomic `renameSync`.
*   **Session-long unlock scope limit (v1):** Once a test is written or run in `(session, repo)`, subsequent source edits in that same session stay unlocked without re-arming after commits.
    *   *Mitigation:* Documented explicitly as a v1 boundary; commit-time verification remains enforced separately by `scripts/sequence-guard.js`.
*   **Sub-2ms latency & fail-open behavior on corrupted state:** Unreadable `tdd-gate-state.json` must not crash hook execution; unreadable `.thumbgate/skill-packs/tdd-gate.json` must fail closed (`block`).
    *   *Mitigation:* Zero subprocesses (`fs.existsSync` walk only); corrupted `tdd-gate-state.json` resets cleanly to `{ entries: {} }` while malformed `tdd-gate.json` marker defaults to `'block'`.

## Non-Functional Requirements

*   **Performance & Latency:** Zero subprocess spawns inside `tdd-gate.js` (`fs.existsSync` directory walk + single bounded JSON read/write, <2ms).
*   **Security & Privacy:** Never records file contents or env vars in `tdd-gate-state.json`—only session key, repo root, timestamps, and relative test path / runner name.
*   **Rollout & Rollback:** Off by default unless opted in via env or repo pack install; instant rollback via `THUMBGATE_TDD_GATE=0`, `disableTddGate({ cwd })`, or `thumbgate unblock tdd-gate`.

## Files

Create or modify exactly these files:

1.  `scripts/tdd-gate.js` (Create): Core TDD state store, path/command classifiers, opt-in mode resolver, `evaluateTddPreToolUse`, `recordTddToolResult`, `recordTddTestEdit`, `enableTddGate`, and `disableTddGate`.
2.  `scripts/skill-packs.js` (Modify): Add `tdd-gate` to `BUILTIN_PACKS`, preserve `gateId` in `listSkillPacks()`, and wire `enableTddGate` in `installSkillPackRules` when `options.cwd` is supplied.
3.  `scripts/gates-engine.js` (Modify): Protect `.thumbgate/skill-packs/*.json` and `tdd-gate-state.json` in `LEARNED_RULE_STORE_FILE` self-protection patterns.
4.  `scripts/gate-check-core.js` (Modify): Wire `tdd-gate` evaluation after `gatesEngine.runAsync` (covering `patchedEdits(input)`) and post-verdict test-edit recording inside `evaluateGateCheck`.
5.  `bin/cli.js` (Modify): Call `tdd-gate.recordTddToolResult(input)` inside `observeToolResult()` so `PostToolUse` and `PostToolUseFailure` test runs unlock source edits.
6.  `tests/tdd-gate.test.js` (Create): Unit and integration tests covering rule pack discovery/installation, path/command classification, blocking before test, red-test unblocking, session/repo isolation, warn/override/hotfix bypass, self-protection, `gate-check-core`, and `observeToolResult`.
7.  `.changeset/tg-13-tdd-gate-pack.md` (Create): Patch changeset for `thumbgate`.

## Detailed Implementation Plan

### 1. `scripts/tdd-gate.js` (Create)

- `resolveRepoRoot(targetPath, cwd)`: resolves git root by walking up for `.git` (no subprocess), falling back to resolved base directory.
- `classifyTargetPath(filePath, repoRoot)`: strips `repoRoot`, checks `non-source` before `test` (requiring code extensions for test files), then `source`.
- `isTestRunnerCommand(command)`: strips shell wrappers and POSIX inline env vars, matches command-position test runners.
- `resolveTddMode({ repoRoot, env, gatesEngine })`: follows exact precedence (`THUMBGATE_TDD_GATE=0|off` -> env/hard-block-opt-in/repo-marker -> `overriddenByOwner('tdd-gate')` downgrade to `'warn'`).
- `enableTddGate({ cwd, mode = 'block' })` and `disableTddGate({ cwd })`: writes or removes `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json`.
- `evaluateTddPreToolUse({ toolName, toolInput, edits, cwd, sessionId, env, gatesEngine })`: evaluates canonicalized edit targets; returns `{ ok: true, mode }` or `{ ok: false, mode, gate: 'tdd-gate', filePath, reason }`.
- `recordTddTestEdit({ sessionId, repoRoot, filePath, env })` & `recordTddTestRun({ sessionId, repoRoot, command, env })`: locked atomic JSON state updates keyed by `${sessionId}::${repoRoot}` (max 100 entries).
- `recordTddToolResult(input, { env } = {})`: handles `PostToolUse` / `PostToolUseFailure` `Bash` test runs and edit tool events when `resolveTddMode({ repoRoot, env }) !== 'off'`.

### 2. `scripts/skill-packs.js` (Modify)

- Add `tdd-gate` to `BUILTIN_PACKS` with `gateId: 'tdd-gate'`, `triggers`, `rules`, and `packTemplate`.
- Include `...(p.gateId ? { gateId: p.gateId } : {})` in `listSkillPacks()`.
- In `installSkillPackRules(name, options = {})`, when `name === 'tdd-gate'` and `options.cwd` is supplied, call `require('./tdd-gate').enableTddGate({ cwd: options.cwd, mode: options.mode || 'block' })`.

### 3. `scripts/gates-engine.js` (Modify)

- Extend `LEARNED_RULE_STORE_FILE` regex with `skill-packs\/[^/\s'";|]+\.json|tdd-gate-state\.json(?:\.lock)?`.

### 4. `scripts/gate-check-core.js` (Modify)

- In `evaluateGateCheckInner`, after `gatesEngine.runAsync(input, ...)` (so hard floors and engine denies always win first), evaluate `tdd-gate.evaluateTddPreToolUse` across `patchedEdits(input)`. Return `denyOutput('[GATE:tdd-gate] ' + res.reason)` on `'block'`, or push warning + `gatesEngine.recordWarnOnlyFire('tdd-gate')` on `'warn'`.
- In `evaluateGateCheck` (outer wrapper), after `withPersonOverrides(...)`, if the final JSON verdict is neither `decision === 'block'`, `permissionDecision === 'deny'`, nor `permissionDecision === 'ask'`, iterate `patchedEdits(input)` and call `recordTddTestEdit` for any `'test'` file when `resolveTddMode` is active (`!== 'off'`).

### 5. `bin/cli.js` (Modify)

- In `observeToolResult()`, add best-effort `try { require(path.join(PKG_ROOT, 'scripts', 'tdd-gate')).recordTddToolResult(input); } catch (_) { /* best-effort */ }`.

### 6. `tests/tdd-gate.test.js` (Create)

- Covers `BUILTIN_PACKS['tdd-gate']`, `listSkillPacks`, `getSkillPack`, `matchSkillPacks`, `installSkillPackRules('tdd-gate', { cwd })`, `disableTddGate`, `classifyTargetPath`, `isTestRunnerCommand`, `evaluateGateCheck` blocking/unblocking/cross-repo/cross-session isolation, `apply_patch` mixed-file blocking, `overriddenByOwner` + `THUMBGATE_HOTFIX_BYPASS`, self-protection on `.thumbgate/skill-packs/tdd-gate.json` and `tdd-gate-state.json`, and `observeToolResult` `PostToolUseFailure` red-test unlocking.

### Verification Plan

*   **Unit & Integration Tests:** `node --test tests/tdd-gate.test.js tests/metaclaw-features.test.js tests/gate-check-core.test.js` (`metaclaw-features.test.js` verifies `scripts/skill-packs.js` built-in pack invariants).
*   **Changeset Gate:** `node scripts/changeset-check.js --base origin/main` (verifies `.changeset/` entry for release-relevant `scripts/` and `bin/` edits).
*   **Design Review Gate:** `node scripts/design-review-gate.js check --base origin/main` (verifies GO stamp and review report integrity across protected gate paths).

--------------------------------------------------------------------------------

*Drafted with EGM*
