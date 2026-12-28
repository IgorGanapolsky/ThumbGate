# TDD Gate Built-In Rule Pack (`TG-13`)

*   **Author:** Antigravity (`antigravity/tg-13-tdd-gate-pack`)
*   **Status:** Proposed
*   **Date:** 2026-12-28

--------------------------------------------------------------------------------

## Overview

`TG-13` is the ThumbGate Task Board item implementing Superpowers idea #3 (a Test-Driven Development "red before green" rule pack).

ThumbGate currently checks test execution only at commit or merge time via `scripts/sequence-guard.js`, which marks a repository dirty on edits and blocks `git commit` or merge until a subsequent passing test run (`tests_passed`) is recorded. Nothing currently prevents an AI coding agent from modifying production source files before writing or running a test first. This design adds `tdd-gate` as a built-in rule pack in `scripts/skill-packs.js`, backed by a pre-action gate module `scripts/tdd-gate.js`, wired into `scripts/gate-check-core.js`, `scripts/gates-engine.js`, and `bin/cli.js`.

## The Problem

1. **Late feedback:** Waiting until `git commit` to check test execution allows agents to rewrite multiple source files speculatively before verifying any test behavior.
2. **Missing built-in pack:** `scripts/skill-packs.js` ships built-in packs (`BUILTIN_PACKS`) for Stripe, Railway, and Database safety, but lacks a built-in TDD ("red before green") rule pack.
3. **Red-test requirement:** In TDD, the *first* test run is expected to fail (red). A gate that only accepts passing tests (`tests_passed`) blocks red-before-green workflows; writing a test file or running a test runner (even if failing) must satisfy the prerequisite.

## Goals

*   Provide `tdd-gate` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) with triggers, rules, `packTemplate`, and `gateId: 'tdd-gate'`, discoverable via `listSkillPacks()`, `getSkillPack('tdd-gate')`, and `matchSkillPacks()`.
*   Block production source-file edits (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`) when `tdd-gate` is active and no test code file has been written/edited or test runner command executed in the current `(session, repo)` scope.
*   Always allow edits to test code files, documentation, configuration (including repo-root or known test/build tool `*.config.*`/`*.rc.*` files), and non-code assets; record allowed test code edits and executed test runner commands (including failing red-phase runs on `PostToolUseFailure` in Claude Code) per `(session, repo)`.
*   Keep `tdd-gate` zero-regression by default: inactive unless opted in via `THUMBGATE_TDD_GATE`, `THUMBGATE_HARD_BLOCK_GATES`, or repo-scoped pack installation (`installSkillPackRules('tdd-gate', { cwd })`).
*   Protect `tdd-gate` configuration markers, directory paths, and session state files from agent tampering via self-protection rules in `scripts/gates-engine.js`.

## Non-Goals

*   Do not parse ASTs or enforce per-function coverage thresholds before allowing edits.
*   Do not gate `Bash` shell file mutations (`>`, `sed -i`, `tee`, `apply_patch <<EOF` heredocs) in v1; only structured edit tool calls (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`) are gated.
*   Do not enable blocking by default across repositories that have not opted into `tdd-gate` (including global strict-mode / `THUMBGATE_GOVERNANCE_MODE=live` sessions).
*   Do not modify `config/design-review-policy.json` or `scripts/design-review-gate.js`.

## Glossary of Existing Subsystems Referenced

*   **`gatesEngine` (`scripts/gates-engine.js`):** ThumbGate's core PreToolUse rule engine. Exposes `runAsync` / `runAsyncCore`, `runHardFloor` (synchronous unconditional checks for secrets, canary decoy credential files, catastrophic commands, and self-protection paths that never bypass even under `THUMBGATE_HOTFIX_BYPASS=1`), `overriddenByOwner(gateId)` (checks time-boxed owner overrides minted by `thumbgate unblock <gateId>`), `recordWarnOnlyFire(gateId)` (increments advisory stats), `rememberDeniedCall(input, output)` (tracks denied calls for session summaries), and `resolveGovernanceMode(env)` (`live`, `simulation`, `batch`, or `sidecar`).
*   **Self-protection patterns (`scripts/gates-engine.js`):** `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR_ARG`, and `isSelfProtectConfigPath` enforce the `self-protect-config` hard floor in `runHardFloor`, preventing agents from editing, moving, or deleting ThumbGate's rule and state stores via `Edit`/`Write` or shell commands.
*   **`evaluateGateCheck` & `evaluateGateCheckInner` (`scripts/gate-check-core.js`):** The `PreToolUse` evaluation pipeline invoked by `thumbgate gate-check` before a tool executes. `evaluateGateCheckInner` evaluates pre-tool checks (`token-shunt-honesty.js` for untargeted large reads, `third-author-governance.js` for copyleft dependencies), honors `THUMBGATE_HOTFIX_BYPASS=1`, expands `apply_patch` payloads via `patchedEdits(input)`, runs `gatesEngine.runAsync` per edit via `judgeEachFile`, merges non-blocking warnings via `withWarnings`, tracks repeated guard trips via `probe-storm-gate` (`observe` / `apply`), and applies session `warn-budget` and `context-budget`. The outer `evaluateGateCheck` wraps `evaluateGateCheckInner` with `withBaseline` (`security-baseline.js`), `strictWarningsAsk` (upgrades high-risk warnings to `'ask'` under `THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live`), `forCodex`, `withPersonOverrides`, and `applyBaselineActivationAndUpsell`. `denyOutput` emits JSON with `decision: 'block'` and `permissionDecision: 'deny'`; `'ask'` prompts the human user to approve or reject the tool call.
*   **`observeToolResult` & `cursor-record` (`bin/cli.js`):** Post-tool hook handlers (`thumbgate observe-tool-result` and `thumbgate cursor-record`). Per `scripts/auto-wire-hooks.js` (`OBSERVE_TOOL_MATCHER = '^(?:Bash|Shell|bash)$|teams.*'`), Claude Code wires both `PostToolUse` (exit 0) and `PostToolUseFailure` (non-zero exit) to `observe-tool-result` for `Bash`/`Shell`; `CODEX_HOOKS` wires `PostToolUse` only (no `PostToolUseFailure`); `CURSOR_LOOP_HOOKS` routes `afterShellExecution` to `cursor-record`; and Gemini/Antigravity/Forge wire no post-tool shell hooks. None of these wire `PostToolUse` to `Edit`/`Write`.
*   **`contextfs` (`scripts/contextfs.js`):** ThumbGate's local structured context store; `registerPreventionRules` persists installed skill-pack rule documents under its `rules` namespace. `packTemplate` (`namespaces`, `maxItems`, `maxChars`, `queryPrefix`) and `triggers` allow `matchSkillPacks()` and RAG context builders to score and retrieve relevant packs.
*   **`resolveSessionKey` (`scripts/session-key.js`):** Resolves a stable session ID from `input.session_id || input.sessionId || input.conversation_id`, falling back to `THUMBGATE_SESSION_ID` or a short-lived local key file when a host omits session IDs.
*   **`THUMBGATE_HARD_BLOCK_GATES` & `THUMBGATE_STRICT_ENFORCEMENT`:** Comma-separated gate ID/prefix list (`tdd-gate`, `tdd-*`) for opt-in blocking, and global strict mode (`=1`) that turns ordinary warnings into blocks/asks.
*   **`CODEX_SANDBOX`:** Environment variable set inside Codex sandboxed runs, directing state paths to `os.tmpdir()/thumbgate` when `THUMBGATE_STATE_DIR` and `XDG_STATE_HOME` are unset.
*   **`changeset-check.js` & `design-review-gate.js`:** CI check scripts verifying `.changeset/*.md` release notes and Elephant-Goldfish Model (`EGM`) design review stamps.

## Critical User Journeys (CUJs)

### CUJ 1: Agent edits a source file without writing or running a test first

*   **Given**: `tdd-gate` is enabled via `installSkillPackRules('tdd-gate', { cwd })`, `THUMBGATE_TDD_GATE=1`, or `THUMBGATE_HARD_BLOCK_GATES=tdd-gate`, and no test has been edited or run in this `(session, repo)`.
*   **When**: The agent invokes `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, or `apply_patch` on `src/billing.js`.
*   **Then**: `evaluateGateCheck` returns `decision: 'block'` / `permissionDecision: 'deny'` naming `[GATE:tdd-gate]` and instructing the agent to write or run a test first, without mutating `sequence-state.json`.

### CUJ 2: Red-before-green workflow succeeds

*   **Given**: `tdd-gate` is enabled for `(session, repo)`.
*   **When**: The agent creates or edits `tests/billing.test.js` (and `evaluateGateCheck` returns neither `block`, `deny`, nor `ask`), OR executes a test runner command (`node --test tests/billing.test.js`) observed via `observeToolResult` (`PostToolUse` on Claude/Codex, or `PostToolUseFailure` on Claude Code for a failing red run) or `cursor-record` (`afterShellExecution` on Cursor), and then edits `src/billing.js`.
*   **Then**: The test edit or test run is recorded for `(session, repo)`, and the subsequent edit to `src/billing.js` is allowed.

### CUJ 3: Cross-repo and cross-session isolation

*   **Given**: A test was edited in `repo-a` during `session-1`.
*   **When**: The agent attempts to edit `/path/to/repo-b/src/app.js` (even if invoked from `repo-a`'s `cwd`) or edits `repo-a/src/app.js` in `session-2` where no test was written or run.
*   **Then**: `tdd-gate` resolves canonical `repoRoot` from the target file path, sees no test recorded for `(session, repo-b)` or `(session-2, repo-a)`, and blocks the edit.

### CUJ 4: Warn mode, owner override, and hotfix bypass

*   **Given**: `THUMBGATE_TDD_GATE=warn` is set, OR the owner ran `thumbgate unblock tdd-gate` (`overriddenByOwner('tdd-gate') === true`), OR `THUMBGATE_HOTFIX_BYPASS=1` is set.
*   **When**: The agent edits a source file before any test is written or run.
*   **Then**: Under `warn` mode or `overriddenByOwner('tdd-gate')`, `evaluateGateCheck` allows the call with a `ThumbGate warning (tdd-gate, not blocked)` note. Under `THUMBGATE_TDD_GATE=0` or `THUMBGATE_HOTFIX_BYPASS=1`, `tdd-gate` does not warn or block.

## Technical Plan (Proposed Design)

### Architecture & Data Flow

```text
PreToolUse (scripts/gate-check-core.js)
  1. evaluateGateCheckInner (after THUMBGATE_HOTFIX_BYPASS=1 early exit):
     - Build edits = extractEditTargets(input, patchedEdits) (only for recognized edit tools:
       Edit, Write, MultiEdit [expanding toolInput.edits[]], NotebookEdit, WriteFile, edit_file,
       write_file, apply_patch; NEVER Read/NotebookRead/Bash).
     - Call tddGate.evaluateTddPreToolUse({ input, edits, cwd, sessionId, env, gatesEngine })
       ONCE per tool call BEFORE judgeEachFile / gatesEngine.runAsync so blocked edits NEVER trip
       sequence-guard.js into marking sequence-state.json dirty:
         * If verdict.ok === false and verdict.mode === 'block':
             - Run gatesEngine.runHardFloor(edit) across patchedEdits(input) FIRST so unconditional
               hard floors (secrets, canary files, self-protection) always win over tdd-gate.
             - If no hard floor fired, construct tddDeny = denyOutput('[GATE:tdd-gate] ' + verdict.reason),
               record block telemetry (gatesEngine.rememberDeniedCall + incrementBlockStat('tdd-gate')),
               pass through probe-storm-gate (observe + apply), and return tddDeny.
         * If verdict.ok === false and verdict.mode === 'warn':
             - Push `ThumbGate warning (tdd-gate, not blocked): ${verdict.reason}` onto `warnings`
               and call `gatesEngine.recordWarnOnlyFire('tdd-gate')` once per tool call so
               `withWarnings`, `warn-budget`, and `context-budget` process it normally.
     - Continue with `judgeEachFile` (`gatesEngine.runAsync`) + `withWarnings(..., warnings)` + budgets.
  2. evaluateGateCheck (outer wrapper after withBaseline, strictWarningsAsk, forCodex,
     withPersonOverrides, and applyBaselineActivationAndUpsell):
     - Inspect the FINAL returned JSON verdict. Only if final verdict is NOT `decision === 'block'`,
       `permissionDecision === 'deny'`, or `permissionDecision === 'ask'`:
         * Call `tddGate.recordAllowedTestEdits(input, finalOut, { edits, env })`, which gates
           strictly on recognized edit tool names, resolves canonical `repoRoot` per edit, checks
           `resolveTddMode !== 'off'`, and calls `recordTddTestEdit` for `'test'` targets.

PostToolUse / PostToolUseFailure (bin/cli.js)
  - observeToolResult() calls `tddGate.recordTddToolResult(input, { env })`:
     * Rejects failed edit events: if `hook_event_name === 'PostToolUseFailure'` or
       `tool_response?.is_error === true` on an edit tool, return without recording.
     * Resolves `sessionId = resolveSessionKey(input, { env })`.
     * For `Bash`/`Shell`: resolves canonical `repoRoot` via `resolveBashRepoRoot(command, baseCwd)`;
       if `resolveTddMode({ repoRoot, env }) !== 'off'` and `isTestRunnerCommand(command)`,
       calls `recordTddTestRun({ sessionId, repoRoot, command, env })` (runs for both
       `PostToolUse` and `PostToolUseFailure` so red tests in Claude Code satisfy TDD).
     * For edit tools (`PostToolUse` only): expands via `extractEditTargets` and calls
       `recordTddTestEdit` idempotently.
  - cursor-record (`bin/cli.js`) calls `tddGate.recordTddCursorEvent(payload, { env })` best-effort
    for Cursor `afterShellExecution` commands matching `isTestRunnerCommand`.
```

### Key Design Choices

1. **Activation & Override Precedence (`resolveTddMode({ repoRoot, env, gatesEngine })`)**:
   - Explicitly avoid `gatesEngine.gateBlocks('tdd-gate', env)` because `gateBlocks()` activates under global `THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live`, which would silently force TDD blocking on repositories that never opted in.
   - Exact precedence order:
     1. Explicit off: if `env.THUMBGATE_TDD_GATE` matches `/^(0|false|off)$/i` -> `'off'`.
     2. Resolve base mode:
        - If `env.THUMBGATE_TDD_GATE` matches `/^(1|true|block|enforce)$/i` -> `'block'` (explicit override even in simulation mode).
        - Else if `env.THUMBGATE_TDD_GATE` matches `/^warn$/i` -> `'warn'`.
        - Else if `hasHardBlockOptIn('tdd-gate', env)` (comma-separated token in `env.THUMBGATE_HARD_BLOCK_GATES` equals `'tdd-gate'` or `<prefix>*` matching `'tdd-gate'`) -> `'block'`.
        - Else if `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json` exists -> read JSON `mode` (`'warn'` or `'block'`; defaults/falls back fail-closed to `'block'` if unreadable or malformed).
        - Else -> `'off'`.
     3. Governance mode shadow check: if base mode is `'block'`, `THUMBGATE_TDD_GATE` is not explicitly `'1'|'true'|'block'|'enforce'`, and `gatesEngine && typeof gatesEngine.resolveGovernanceMode === 'function' && ['simulation', 'batch'].includes(gatesEngine.resolveGovernanceMode(env))`, downgrade to `'warn'`.
     4. Owner override check: if resulting mode is `'block'` and `gatesEngine && typeof gatesEngine.overriddenByOwner === 'function' && gatesEngine.overriddenByOwner('tdd-gate')`, downgrade to `'warn'`.

2. **Canonical Path Resolution & Classification (`classifyTargetPath(filePath, repoRoot)`)**:
   - **Realpath canonicalization:** Resolve `repoRoot` and target `absPath` (walking up to the deepest existing ancestor for new files via `fs.realpathSync` so `/tmp/...` vs `/private/tmp/...` on macOS never splits `${sessionId}::${repoRoot}` keys or breaks `path.relative(repoRoot, absPath)`).
   - Convert `filePath` to a repo-relative POSIX path (`path.relative(realRepoRoot, realAbsPath)` when inside `realRepoRoot`, else normalized path) **before** matching directory patterns, so a workspace under `/tmp/tests/project/` computes `src/app.js` (`'source'`), not `'test'`.
   - **Check `non-source` BEFORE `test`:**
     - Docs/config/metadata: `.md`, `.mdx`, `.txt`, `.rst`, `.adoc`, `.json`, `.yaml`, `.yml`, `.toml`, `.ini`, `.lock`, `.env*`, `.changeset/`, `.github/`, `.claude/`, `.cursor/`, `.thumbgate/`, `docs/`, `Dockerfile*`, `Makefile`, `LICENSE*`.
     - Tool config files: JS/TS config filenames matching `/\.(?:config|rc)\.(?:js|mjs|cjs|ts|mts|cts)$/i` ONLY when at repo root (`!relPath.includes('/')`) OR matching known test/build tool config basenames (`jest`, `vitest`, `playwright`, `cypress`, `eslint`, `prettier`, `babel`, `vite`, `webpack`, `rollup`, `tsup`, `tailwind`, `postcss`, `next`, `nuxt`, `astro`, `svelte`, `tsconfig`, `mocha`, `ava`), so `src/db.config.ts` and `src/app.config.js` remain `'source'`.
     - Editing `tests/README.md` or `tests/fixtures/sample.json` classifies as `'non-source'` (allowed, does **not** unlock source edits).
   - **Check `test` next (restricted to recognized code extensions):**
     - Recognized code extensions set `CODE_EXT_RE`: `(?:js|mjs|cjs|ts|tsx|jsx|mts|cts|py|go|rs|java|kt|rb|php|c|cc|cpp|h|hpp|cs|swift|sh|bash|zsh|sql)`.
     - Test directory under repo root `(?:^|\/)(?:tests?|__tests__|spec|specs|e2e|integration)\/.*\.` + `CODE_EXT_RE`, OR
     - Test filename patterns: `\.(?:test|spec|e2e|integration)\.` + `CODE_EXT_RE` + `$` (never matching `.test.snap`), `_test\.(?:go|py|rs|rb|ts|js|mjs|cjs)$`, `(?:^|\/)test_[^/]+\.py$`, `(?:^|\/)[^/]+(?:Test|Tests|Spec)\.(?:java|kt|cs|swift)$`.
   - **Check `source`:**
     - Any file matching `CODE_EXT_RE` not classified as `non-source` or `test`. Other non-code assets (`.css`, `.svg`, `.png`, `.snap`) return `'non-source'`.
   - **`apply_patch` & `MultiEdit` rule:**
     - Shared `extractEditTargets(input, patchedEditsFn)` checks `EDIT_TOOL_NAMES` (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `WriteFile`, `edit_file`, `write_file`, `apply_patch`), expands `apply_patch` via `patchedEditsFn(input)`, and expands `MultiEdit` `toolInput.edits[]` items (using `item.file_path || item.path || toolInput.file_path || ...`), extracting `file_path || path || filePath || target_path || notebook_path`.
     - If an unparseable `apply_patch` fallback has no extractable file path, `tdd-gate` fails open for that unparseable shape (leaving safety checks to `gatesEngine`).
     - Otherwise, if any target in the call classifies as `'source'` and `(sessionId, repoRoot)` has neither a prior test edit nor a prior test run, the entire call is flagged/blocked—even if the same `apply_patch` or `MultiEdit` also touches a test file (write or run the test first, then edit source).
     - In `warn` mode, emit at most one warning and one `recordWarnOnlyFire('tdd-gate')` increment per tool call.

3. **Quote-Aware Test-Runner Command Detection (`isTestRunnerCommand` & `resolveBashRepoRoot`)**:
   - Split shell commands using a single-pass quote- and escape-aware scanner: track `'...'`, `"..."`, `\` escapes outside `'...'`, and `$(...)`/backtick depth so operators (`&&`, `||`, `;`, `|`, `\n`) *inside* quotes (e.g. `echo "status && npm test"`, `git commit -m "fix; pytest fails"`, `grep -E "jest|vitest" package.json`) stay inside the command's arguments and NEVER split into fake segments.
   - Track `cd <dir>` sequentially across segments (resolving relative paths against the running `cwd`, starting from `input.cwd || process.cwd()`), plus `git -C <dir>` and package-manager directory flags (`--prefix <dir>`, `-C <dir>`, `--dir <dir>`, `--cwd <dir>`), canonicalizing the resulting path with `fs.realpathSync`.
   - Strip leading `cd <dir>`, `sudo`, `command`, `time`, `nohup`, `env VAR=val`, and POSIX inline assignments (`[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)`), and strip mid-command directory/workspace flags (`--prefix <dir>`, `-C <dir>`, `--dir <dir>`, `--cwd <dir>`) between `npm`/`pnpm`/`yarn` and `test` / `run test` so `npm --prefix ../repo-b test` matches and attributes to `repo-b`.
   - Recognized command-position runners (`npx`/`pnpx`/`bunx` optional):
     `node --test`, `npm test`, `npm t`, `npm run test(?::[\w:-]+)?`, `pnpm test`, `pnpm run test(?::[\w:-]+)?`, `yarn test`, `bun test`, `pytest`, `python3? -m (?:pytest|unittest)`, `vitest`, `jest`, `mocha`, `ava`, `cargo test`, `go test`, `rspec`, `phpunit`, `mvn test`, `gradle test`, `dotnet test`.

4. **State Storage, Locking & Repo/Session Isolation**:
   - Session ID resolved identically in `gate-check-core.js`, `observeToolResult()`, and `cursor-record` via `resolveSessionKey(input, { env })`.
   - State path: `env.THUMBGATE_TDD_STATE_PATH` or `path.join(stateDir, 'tdd-gate-state.json')` where `stateDir` resolves `THUMBGATE_STATE_DIR`, `XDG_STATE_HOME/thumbgate`, `CODEX_SANDBOX` (`os.tmpdir()/thumbgate`), or `HOME/.thumbgate`.
   - State JSON keyed by `${sessionId}::${realRepoRoot}` storing `{ testWrittenAt, testFile, testRunAt, testCommand, updatedAt }`, bounded to 100 entries (evicting oldest `updatedAt`).
   - Writes acquire an exclusive lockfile (`<statePath>.lock` via `O_CREAT | O_EXCL`) using a non-spinning `Atomics.wait` sleep loop capped at 50ms total (cleaning stale locks >5s old; if still contended after 50ms, logs a stderr contention warning and skips without hanging `THUMBGATE_HOOK_BUDGET_MS`) and write via temp-file + `renameSync`.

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
   - Omit `gateId` on existing packs in `listSkillPacks()`, including `...(p.gateId ? { gateId: p.gateId } : {})` when present.
   - Validate `options.mode` (`'block'` or `'warn'`, throwing `RangeError` on invalid values) in both `enableTddGate` and `installSkillPackRules`.
   - Update `installSkillPackRules(name, options = {})`: when `name === 'tdd-gate'` and `options.cwd` is supplied, call `require('./tdd-gate').enableTddGate({ cwd: options.cwd, mode: options.mode || 'block' })` and return `{ ...result, tddGateEnabled: true, mode }`. If `options.cwd` is omitted for `'tdd-gate'`, return `{ ...result, tddGateEnabled: false, warning: 'Pass { cwd } or set THUMBGATE_TDD_GATE=1 to enable repo-scoped TDD enforcement.' }` without mutating `process.cwd()`.

6. **Self-Protection (`scripts/gates-engine.js`)**:
   - Do **not** add these paths to `LEARNED_RULE_STORE_FILE` (whose bare-filename check in `isSelfProtectConfigPath` would match `config/skill-packs/*.json`).
   - Instead, add explicit anchored clauses to `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR_ARG`, and `isSelfProtectConfigPath`:
     - Target & `isSelfProtectConfigPath`: `(?:^|\/)\.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json$` and `(?:^|\/)tdd-gate-state\.json(?:\.lock)?$`.
     - Command pattern: `\.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json\b`, `\btdd-gate-state\.json(?:\.lock)?(?![\w.-])`, plus state-dir wipe protection `(?:^|\s)(?:\$THUMBGATE_STATE_DIR|\$XDG_STATE_HOME\/thumbgate|\/tmp\/thumbgate)\/?(?:\*)?(?=$|[\s;|&])`.
     - `LEARNED_RULE_STORE_DIR_ARG`: extend to match `\.thumbgate(?:-compat)?\/skill-packs(?:\/\*?)?$` so `rm -rf .thumbgate/skill-packs`, `rm -rf .thumbgate/skill-packs/*`, and `mv .thumbgate/skill-packs /tmp/off` are blocked.

## Alternatives Considered

### Alternative A: Implement TDD gate inside `scripts/sequence-guard.js`

*   **Pros:** Reuses `sequence-state.json`.
*   **Cons:** `sequence-guard.js` tracks repo-wide `dirty` flags globally per repo (not per session) and runs unconditionally inside `gatesEngine.runAsyncCore`, making opt-in mode, `apply_patch` decomposition, and `overriddenByOwner` / `THUMBGATE_TDD_GATE` integration awkward.
*   **Reason for Rejection:** Rejected: keeping `scripts/tdd-gate.js` separate from `sequence-guard.js` preserves clean `(session, repo)` isolation and decouples opt-in pre-edit TDD enforcement from commit-time verification.

### Alternative B: Place TDD gate inside `scripts/gates-engine.js` (`runAsyncCore`)

*   **Pros:** Covers callers that invoke `gates-engine.js` directly without `gate-check-core.js`.
*   **Cons:** `apply_patch` decomposition (`patchedEdits(input)`), `token-shunt-honesty.js`, `third-author-governance.js`, `security-baseline.js`, and `withPersonOverrides` all live in `scripts/gate-check-core.js`, and `thumbgate gate-check` routes through `gate-check-core.js`.
*   **Reason for Rejection:** Rejected: `gate-check-core.js` is the single PreToolUse entry point with `patchedEdits` decomposition and post-baseline verdict checking, matching `token-shunt-honesty.js` and `third-author-governance.js`.

### Alternative C: Advisory-only rule pack in `scripts/skill-packs.js` without PreToolUse blocking

*   **Pros:** Zero changes to `gate-check-core.js`.
*   **Cons:** Fails the `TG-13` requirement ("block source edits with no test written/run first") and reduces the gate to non-enforced prompt text.
*   **Reason for Rejection:** Rejected: ThumbGate's core value proposition is deterministic PreToolUse enforcement, not advisory reminders alone.

## Risks & Mitigations

*   **Self-protection bypass / state forgery:** An agent could try to edit or delete `.thumbgate/skill-packs/tdd-gate.json`, `.thumbgate/skill-packs/`, or `tdd-gate-state.json`.
    *   *Mitigation:* Anchored clauses in `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR_ARG`, and `isSelfProtectConfigPath` (`scripts/gates-engine.js`) block edits, moves, and directory wipes across all state dirs (`HOME`, `XDG_STATE_HOME`, `CODEX_SANDBOX`, `THUMBGATE_TDD_STATE_PATH`).
*   **Host hook coverage for red-phase test runs:** `CODEX_HOOKS` in `scripts/auto-wire-hooks.js` omits `PostToolUseFailure`, Cursor `afterShellExecution` routes to `cursor-record`, and Gemini/Antigravity/Forge lack post-tool shell hooks.
    *   *Mitigation:* `observeToolResult` unlocks on both `PostToolUse` and `PostToolUseFailure` (Claude Code); `cursor-record` unlocks on passing Cursor shell test runs (`Codex` `PostToolUse` likewise unlocks passing runs). On hosts without `PostToolUseFailure` or post-shell hooks, writing/editing the test file first via `PreToolUse` still unlocks subsequent source edits cleanly.
*   **Test-edit recording in `PreToolUse` vs `PostToolUse`:** Because `OBSERVE_TOOL_MATCHER` in `scripts/auto-wire-hooks.js` does not attach `PostToolUse` to `Edit`/`Write`, test-file edits record in `evaluateGateCheck` after the final verdict (`block`/`deny`/`ask` excluded). If a user manually declines a host UI permission prompt on an allowed test edit, that test edit could still record.
    *   *Mitigation:* Recording runs only on recognized edit tools after all ThumbGate blocking/asking wrappers pass, and `Bash` test runs never record in `PreToolUse` (only in `PostToolUse`/`PostToolUseFailure`/`cursor-record`). `PostToolUseFailure` on edit tools is rejected.
*   **`Bash` file-mutation vectors & arbitrary runner path args (v1 scope):** Shell redirections (`cat > src/app.js`, `sed -i`), heredoc `apply_patch <<`, and target-scoped commands without `cd`/`-C`/`--prefix` (e.g. `pytest /other/repo/tests/`) are outside v1 enforcement/attribution.
    *   *Mitigation:* Documented explicitly in `Non-Goals` and `Risks & Mitigations`; `cd`, `git -C`, and `--prefix`/`-C`/`--dir`/`--cwd` flags on `npm`/`pnpm`/`yarn` are resolved accurately.
*   **Hook timeout & shadow-mode precedence:** On hook timeout (>4000ms), `evaluateGateCheckBudgeted` delegates to `timeoutVerdictInner`, which only checks `evaluateBlockingFloor` (where `tdd-gate` is absent), so `tdd-gate` fails open on timeout unless `timeoutMustDeny` triggers. Under `THUMBGATE_GOVERNANCE_MODE=simulation|batch`, `tdd-gate` downgrades to `'warn'` unless `THUMBGATE_TDD_GATE=1` explicitly forces `'block'`.
*   **Session-long unlock & lock contention:** Once a test is written/run in `(session, repo)`, source edits in that session stay unlocked across commits (commit verification stays enforced by `sequence-guard.js`). Lock acquisition uses `Atomics.wait` capped at 50ms and logs contention before failing open so `THUMBGATE_HOOK_BUDGET_MS` is never exhausted.

## Non-Functional Requirements

*   **Performance & Latency:** Zero subprocess spawns inside `tdd-gate.js` (`fs.existsSync` directory walk + bounded JSON read/write with 50ms `Atomics.wait` lock cap, <2ms typical).
*   **Security & Privacy:** Never records file contents or env vars in `tdd-gate-state.json`—only session key, canonical repo root, timestamps, and relative test path / runner name.
*   **Rollout & Rollback:** Off by default unless opted in via env or repo pack install; instant rollback via `THUMBGATE_TDD_GATE=0`, `disableTddGate({ cwd })` (note: `disableTddGate` removes `.thumbgate/skill-packs/tdd-gate.json` enforcement while leaving `contextfs` advisory prevention rules), or `thumbgate unblock tdd-gate`.

## Files

Create or modify exactly these files:

1.  `scripts/tdd-gate.js` (Create): Core TDD state store, canonical repo/path/command classifiers, opt-in mode resolver, `extractEditTargets`, `evaluateTddPreToolUse`, `recordAllowedTestEdits`, `recordTddToolResult`, `recordTddCursorEvent`, `recordTddTestEdit`, `enableTddGate`, and `disableTddGate`.
2.  `scripts/skill-packs.js` (Modify): Add `tdd-gate` to `BUILTIN_PACKS`, preserve `gateId` in `listSkillPacks()`, and wire `enableTddGate` in `installSkillPackRules` when `options.cwd` is supplied (warning when omitted).
3.  `scripts/gates-engine.js` (Modify): Protect `.thumbgate/skill-packs/*.json`, `.thumbgate/skill-packs` directory args, `tdd-gate-state.json(.lock)`, and state-dir wipes in `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR_ARG`, and `isSelfProtectConfigPath`.
4.  `scripts/gate-check-core.js` (Modify): Wire `tdd-gate` evaluation before `judgeEachFile`/`gatesEngine.runAsync` (running `runHardFloor` first on blocks, recording deny telemetry + `probe-storm-gate`, pushing warnings before `withWarnings`) and `recordAllowedTestEdits` on the final output of `evaluateGateCheck`.
5.  `bin/cli.js` (Modify): Call `tdd-gate.recordTddToolResult(input)` inside `observeToolResult()` and `tdd-gate.recordTddCursorEvent(payload)` inside `cursor-record`.
6.  `tests/tdd-gate.test.js` (Create): Unit and integration tests covering rule pack discovery/installation, path/command classification, macOS symlink/realpath normalization, quote-aware splitting, `npm --prefix` & sequential `cd` repo resolution, blocking before test, red-test unblocking, `sequence-state.json` staying clean on blocked edits, `Read` non-edit non-unlock, `MultiEdit` & `apply_patch` mixed-file blocking, `overriddenByOwner` + `THUMBGATE_HOTFIX_BYPASS`, self-protection (including `rm -rf .thumbgate/skill-packs`), `gate-check-core`, `observeToolResult`, and `cursor-record`.
7.  `.changeset/tg-13-tdd-gate-pack.md` (Create): Patch changeset for `thumbgate`.

## Detailed Implementation Plan

### 1. `scripts/tdd-gate.js` (Create)

- `canonicalPath(p)`: resolves symlinks via `fs.realpathSync`, walking up to deepest existing ancestor if `p` does not exist yet.
- `resolveRepoRoot(targetPath, cwd)`: walks up from `path.dirname(targetPath)` (or `cwd`) looking for `.git` without spawning `git`, falling back to canonical `path.dirname(absTargetPath)` for file edits or canonical `cwd` for `Bash`.
- `resolveBashRepoRoot(command, baseCwd)`: scans quote-aware shell segments left-to-right tracking `cd <dir>`, `git -C <dir>`, and `--prefix`/`-C`/`--dir`/`--cwd <dir>` up to the test-runner segment, then calls `resolveRepoRoot(null, effectiveCwd)`.
- `classifyTargetPath(filePath, repoRoot)`: canonicalizes both paths, computes repo-relative path, checks `non-source` (including repo-root or known tool `*.config.*`/`*.rc.*`) before `test` (`CODE_EXT_RE` required), then `source`.
- `isTestRunnerCommand(command)`: quote/escape-aware scanner + wrapper/inline-env/flag stripping matching command-position test runners.
- `extractEditTargets(input, patchedEditsFn)`: strictly filters to recognized edit tool names (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `WriteFile`, `edit_file`, `write_file`, `apply_patch`), expands `apply_patch` via `patchedEditsFn` and `MultiEdit` `toolInput.edits[]`, and extracts `file_path || path || filePath || target_path || notebook_path`.
- `resolveTddMode({ repoRoot, env, gatesEngine })`: follows exact precedence (`THUMBGATE_TDD_GATE=0|off` -> env/hard-block-opt-in/repo-marker -> governance simulation/batch downgrade -> `overriddenByOwner('tdd-gate')` downgrade).
- `enableTddGate({ cwd, mode = 'block' })` and `disableTddGate({ cwd })`: validates `mode` (`'block' | 'warn'`), writes or removes `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json`.
- `evaluateTddPreToolUse({ input, edits, cwd, sessionId, env, gatesEngine })`: evaluates canonicalized edit targets once per tool call; returns `{ ok: true, mode }` or `{ ok: false, mode, gate: 'tdd-gate', filePath, reason }`.
- `recordTddTestEdit({ sessionId, repoRoot, filePath, env })` & `recordTddTestRun({ sessionId, repoRoot, command, env })`: locked atomic JSON state updates keyed by `${sessionId}::${realRepoRoot}` (max 100 entries, 50ms `Atomics.wait` lock cap).
- `recordAllowedTestEdits(input, finalJsonOutput, { edits, env })`: parses `finalJsonOutput`; if not `block`/`deny`/`ask`, records `'test'` edit targets when `resolveTddMode` is active.
- `recordTddToolResult(input, { env } = {})` & `recordTddCursorEvent(payload, { env } = {})`: ignores failed edit tools (`hook_event_name === 'PostToolUseFailure'` or `tool_response?.is_error === true`); records `Bash`/`Shell` test runs (and `PostToolUse` edit test writes) when `resolveTddMode({ repoRoot, env }) !== 'off'`.

### 2. `scripts/skill-packs.js` (Modify)

- Add `tdd-gate` to `BUILTIN_PACKS` with `gateId: 'tdd-gate'`, `triggers`, `rules`, and `packTemplate`.
- Include `...(p.gateId ? { gateId: p.gateId } : {})` in `listSkillPacks()`.
- In `installSkillPackRules(name, options = {})`, when `name === 'tdd-gate'`, validate `options.mode` (if provided) and call `enableTddGate` if `options.cwd` is supplied, else return `{ ...result, tddGateEnabled: false, warning }`.

### 3. `scripts/gates-engine.js` (Modify)

- Add explicit anchored clauses for `.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json`, `\.thumbgate(?:-compat)?\/skill-packs(?:\/\*?)?`, `tdd-gate-state\.json(?:\.lock)?`, and state-dir wipes to `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR_ARG`, and `isSelfProtectConfigPath`.

### 4. `scripts/gate-check-core.js` (Modify)

- In `evaluateGateCheckInner`, after `THUMBGATE_HOTFIX_BYPASS === '1'` early exit and before `judgeEachFile`, evaluate `tddGate.evaluateTddPreToolUse` once across `extractEditTargets(input, patchedEdits)`.
  - If blocked (`verdict.mode === 'block'`): run `gatesEngine.runHardFloor(edit)` across `patchedEdits(input)` first; if none fires, build `denyOutput('[GATE:tdd-gate] ' + verdict.reason)`, record block stats + `rememberDeniedCall`, run `probe-storm-gate` (`observe` + `apply`), and return.
  - If warned (`verdict.mode === 'warn'`): push warning onto `warnings` and call `gatesEngine.recordWarnOnlyFire('tdd-gate')` once before `withWarnings(await judgeEachFile(...), warnings)`.
- In `evaluateGateCheck`, call `tddGate.recordAllowedTestEdits(input, out, { env })` on the final output after `applyBaselineActivationAndUpsell` / `forCodex`.

### 5. `bin/cli.js` (Modify)

- In `observeToolResult()`, add best-effort `try { require(path.join(PKG_ROOT, 'scripts', 'tdd-gate')).recordTddToolResult(input); } catch (_) { /* best-effort */ }`.
- In `case 'cursor-record':`, add best-effort `try { require('../scripts/tdd-gate').recordTddCursorEvent(cursorPayload); } catch (_) { /* best-effort */ }` (parsing stdin once for both `cursor-shell-gate` and `tdd-gate`).

### 6. `tests/tdd-gate.test.js` (Create)

- Full coverage per `Files` item #6 above.

### Verification Plan

*   **Unit & Integration Tests:** `node --test tests/tdd-gate.test.js tests/metaclaw-features.test.js tests/gate-check-core.test.js` (`metaclaw-features.test.js` verifies `scripts/skill-packs.js` built-in pack invariants).
*   **Changeset Gate:** `node scripts/changeset-check.js --base origin/main` (verifies `.changeset/` entry for release-relevant `scripts/` and `bin/` edits).
*   **Design Review Gate:** `node scripts/design-review-gate.js check --base origin/main` (verifies `GO` stamp and review report integrity across protected gate paths).

--------------------------------------------------------------------------------

*Drafted with EGM*
