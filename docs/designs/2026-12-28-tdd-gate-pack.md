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
*   Protect `tdd-gate` configuration markers, directory paths, and per-session state files from agent tampering via self-protection rules in `scripts/gates-engine.js`.

## Non-Goals

*   Do not parse ASTs or enforce per-function coverage thresholds before allowing edits.
*   Do not gate `Bash` shell file mutations (`>`, `sed -i`, `tee`, `apply_patch <<EOF` heredocs) in v1; only structured edit tool calls (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`) are gated.
*   Do not wire Cursor (`CURSOR_LOOP_HOOKS` uses `cursor-pretool --shell-only` without `gate-check` on file edits) in v1.
*   Do not enable blocking by default across repositories that have not opted into `tdd-gate` (including global strict-mode / `THUMBGATE_GOVERNANCE_MODE=live` sessions).
*   Do not modify `config/design-review-policy.json` or `scripts/design-review-gate.js`.

## Glossary of Existing Subsystems Referenced

*   **`gatesEngine` (`scripts/gates-engine.js`):** ThumbGate's core PreToolUse rule engine. Exposes `runAsync` / `runAsyncCore`, `runHardFloor` (synchronous unconditional checks for secrets, canary decoy credential files, catastrophic commands, and self-protection paths that never bypass even under `THUMBGATE_HOTFIX_BYPASS=1`), `overriddenByOwner(gateId)` (checks time-boxed owner overrides minted by `thumbgate unblock <gateId>`), `recordWarnOnlyFire(gateId)` (increments advisory stats), `recordStat(gateId, decision, latencyMs, { toolName, toolInput })` (increments block/allow/warn stats), `rememberDeniedCall(input, output)` (tracks denied calls for `repeat-after-deny`), and `resolveGovernanceMode(env)` (`live`, `simulation`, `batch`, or `sidecar`).
*   **Self-protection patterns (`scripts/gates-engine.js`):** `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR_ARG`, and `isSelfProtectConfigPath` enforce the `self-protect-config` hard floor in `runHardFloor`, preventing agents from editing, moving, or deleting ThumbGate's rule and state stores via `Edit`/`Write` or shell commands.
*   **`evaluateGateCheck`, `evaluateGateCheckInner`, & `evaluateGateCheckBudgeted` (`scripts/gate-check-core.js`):** The `PreToolUse` evaluation pipeline invoked by `thumbgate gate-check` before a tool executes. `evaluateGateCheckInner` evaluates pre-tool checks (`token-shunt-honesty.js` for untargeted large reads, `third-author-governance.js` for copyleft dependencies), honors `THUMBGATE_HOTFIX_BYPASS=1`, expands multi-file edits via `patchedEdits(input)`, runs `gatesEngine.runAsync` per edit via `judgeEachFile`, merges non-blocking warnings via `withWarnings`, tracks repeated guard trips via `probe-storm-gate` (`observe` / `apply`), and applies session `warn-budget` and `context-budget`. The outer `evaluateGateCheck` wraps `evaluateGateCheckInner` with `withBaseline` (`security-baseline.js`), `strictWarningsAsk` (upgrades high-risk warnings to `'ask'` under `THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live`), `forCodex`, `withPersonOverrides` (`admin-override` dashboard allow-once/disabled-rule overrides), and `applyBaselineActivationAndUpsell`. `evaluateGateCheckBudgeted` enforces `THUMBGATE_HOOK_BUDGET_MS` (4000ms default), falling back to `timeoutVerdict` (`evaluateBlockingFloor`) on timeout. `denyOutput` emits JSON with `decision: 'block'` and `permissionDecision: 'deny'`; `'ask'` prompts the human user to approve or reject the tool call.
*   **`observeToolResult` (`bin/cli.js`):** The `PostToolUse` / `PostToolUseFailure` hook handler (`thumbgate observe-tool-result`). Per `scripts/auto-wire-hooks.js` (`OBSERVE_TOOL_MATCHER = '^(?:Bash|Shell|bash)$|teams.*'`), Claude Code wires both `PostToolUse` (exit 0) and `PostToolUseFailure` (non-zero exit) to `observe-tool-result` for `Bash`/`Shell`; `CODEX_HOOKS` wires `PostToolUse` only (no `PostToolUseFailure`); and Gemini/Antigravity/Forge wire no post-tool shell hooks. None of these wire `PostToolUse` to `Edit`/`Write`.
*   **`contextfs` (`scripts/contextfs.js`):** ThumbGate's local structured context store; `registerPreventionRules` persists installed skill-pack rule documents under its `rules` namespace. `packTemplate` (`namespaces`, `maxItems`, `maxChars`, `queryPrefix`) and `triggers` allow `matchSkillPacks()` and RAG context builders to score and retrieve relevant packs.
*   **`resolveSessionKey` (`scripts/session-key.js`):** Resolves a stable session ID from `input.session_id || input.sessionId || input.conversation_id`, falling back to `THUMBGATE_SESSION_ID` or a short-lived local key file when a host omits session IDs.
*   **`THUMBGATE_HARD_BLOCK_GATES` & `THUMBGATE_STRICT_ENFORCEMENT`:** Comma-separated gate ID/prefix list (`tdd-gate`, `tdd-*`) for opt-in blocking, and global strict mode (`=1`) that turns ordinary warnings into blocks/asks.
*   **`CODEX_SANDBOX`:** Environment variable set inside Codex sandboxed runs, directing state paths to `path.join(os.tmpdir(), 'thumbgate')` when `THUMBGATE_STATE_DIR` and `XDG_STATE_HOME` are unset.
*   **`changeset-check.js` & `design-review-gate.js`:** CI check scripts verifying `.changeset/*.md` release notes and Elephant-Goldfish Model (`EGM`) design review stamps.

## Critical User Journeys (CUJs)

### CUJ 1: Agent edits a source file without writing or running a test first

*   **Given**: `tdd-gate` is enabled via `installSkillPackRules('tdd-gate', { cwd })`, `THUMBGATE_TDD_GATE=1`, or `THUMBGATE_HARD_BLOCK_GATES=tdd-gate`, and no test has been edited or run in this `(session, repo)`.
*   **When**: The agent invokes `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, or `apply_patch` on `src/billing.js`.
*   **Then**: `evaluateGateCheck` returns `decision: 'block'` / `permissionDecision: 'deny'` naming `[GATE:tdd-gate]` and instructing the agent to write or run a test first, without mutating `sequence-state.json`. Once the agent writes or runs a test, retrying the exact same `Edit`/`Write` succeeds cleanly.

### CUJ 2: Red-before-green workflow succeeds

*   **Given**: `tdd-gate` is enabled for `(session, repo)`.
*   **When**: The agent creates or edits `tests/billing.test.js` (and `evaluateGateCheck` returns neither `block`, `deny`, nor `ask`), OR executes a test runner command (`node --test tests/billing.test.js`) observed via `observeToolResult` (`PostToolUse` on Claude Code / Codex, or `PostToolUseFailure` on Claude Code for a failing red test run), and then edits `src/billing.js`.
*   **Then**: The test edit or test run is recorded for `(session, repo)`, and the subsequent edit to `src/billing.js` is allowed.

### CUJ 3: Cross-repo and cross-session isolation

*   **Given**: A test was edited in `repo-a` during `session-1`.
*   **When**: The agent attempts to edit `/path/to/repo-b/src/app.js` (even if invoked from `repo-a`'s `cwd`) or edits `repo-a/src/app.js` in `session-2` where no test was written or run.
*   **Then**: `tdd-gate` resolves canonical `repoRoot` from the target file path, sees no test recorded for `(session, repo-b)` or `(session-2, repo-a)`, and blocks the edit.

### CUJ 4: Warn mode, owner override, admin override, and hotfix bypass

*   **Given**: `THUMBGATE_TDD_GATE=warn` is set, OR the owner ran `thumbgate unblock tdd-gate` (`overriddenByOwner('tdd-gate') === true`), OR the admin dashboard (`withPersonOverrides`) granted a one-time allow / rule disable for `tdd-gate`, OR `THUMBGATE_HOTFIX_BYPASS=1` is set.
*   **When**: The agent edits a source file before any test is written or run.
*   **Then**: Under `warn` mode or `overriddenByOwner('tdd-gate')`, `evaluateGateCheck` allows the call with a `ThumbGate warning (tdd-gate, not blocked)` note. Under an `admin-override` grant (`withPersonOverrides`), `THUMBGATE_TDD_GATE=0`, or `THUMBGATE_HOTFIX_BYPASS=1`, the call is allowed without blocking.

## Technical Plan (Proposed Design)

### Architecture & Data Flow

```text
PreToolUse (scripts/gate-check-core.js)
  1. patchedEdits(input):
     - Expand `apply_patch` into per-file synthetic `Edit` entries (existing behavior).
     - Expand `MultiEdit` `toolInput.edits[]`: resolve each item's path via
       `edit.file_path || edit.path || edit.filePath || edit.target_path || toolInput.file_path || toolInput.path || toolInput.filePath || toolInput.target_path`.
       If `edits` is missing/empty or yields no paths, return `[input]`. Otherwise group edits by
       resolved path in a `Map` and emit per-file entries preserving `tool_name: 'MultiEdit'` with
       `tool_input: { ...toolInput, file_path: file, edits: parts }` so `settingsEditKeepsGuard`,
       `EDIT_LIKE_TOOLS`, `withPersonOverrides` (`patchedEdits(input).length === 1` for single-file
       `MultiEdit`), and `tdd-gate` all operate consistently.
  2. evaluateGateCheckInner (after THUMBGATE_HOTFIX_BYPASS=1 early exit):
     - Resolve `sessionId = require('./session-key').resolveSessionKey(input, { env })`.
     - Build `edits = tddGate.extractEditTargets(input, patchedEdits)` (strictly for recognized edit
       tools: Edit, Write, MultiEdit, NotebookEdit, WriteFile, edit_file, write_file, apply_patch;
       NEVER Read/NotebookRead/Bash).
     - Call `tddGate.evaluateTddPreToolUse({ input, edits, cwd, sessionId, env, gatesEngine })`
       ONCE per tool call BEFORE `judgeEachFile` / `gatesEngine.runAsync` so blocked edits NEVER
       trip `sequence-guard.js` into marking `sequence-state.json` dirty:
         * If `verdict.ok === false && verdict.mode === 'block'`:
             - Run `gatesEngine.runHardFloor(edit)` across `patchedEdits(input)` FIRST; if any
               floor returns a `'deny'`/`'block'` verdict (`parsed.decision === 'block'` or
               `hso.permissionDecision === 'deny'`), pick `floorOutput = strictest(denyFloorOutputs)`,
               call `gatesEngine.rememberDeniedCall(input, floorOutput)`, and return `floorOutput`
               so unconditional hard floors (secrets, canary files, self-protection) always win.
               (An `'ask'` hard floor never suppresses a `tdd-gate` block.)
             - Otherwise construct `tddDeny = denyOutput('[GATE:tdd-gate] ' + verdict.reason)`,
               record `gatesEngine.recordStat('tdd-gate', 'block', null, { toolName, toolInput })`
               (do NOT call `rememberDeniedCall`, because `repeat-after-deny` would permanently
               block the legitimate retry after a test is written!), pass through
               `probe-storm-gate.observe(tddDeny, { sessionId, toolName, toolInput, env })` +
               `probe-storm-gate.apply(tddDeny, storm, { env, gatesEngine, toolName, toolInput })`,
               and return it.
         * If `verdict.ok === false && verdict.mode === 'warn'`:
             - Push `ThumbGate warning (tdd-gate, not blocked): ${verdict.reason}` onto `warnings`
               and call `gatesEngine.recordWarnOnlyFire('tdd-gate')` once per tool call so
               `withWarnings`, `warn-budget`, and `context-budget` process it normally.
     - Continue with `judgeEachFile` (`gatesEngine.runAsync`) + `withWarnings(..., warnings)` + budgets.
  3. evaluateGateCheck & evaluateGateCheckBudgeted:
     - `evaluateGateCheckBudgeted` creates a fresh `budgetState = { timedOut: false }`, passes
       `{ ...options, budgetState }` to `evaluateGateCheck` without mutating caller `options`, and
       sets `budgetState.timedOut = true` immediately on timeout.
     - In `evaluateGateCheck`, inspect the FINAL returned JSON verdict `out` (after `withBaseline`,
       `strictWarningsAsk`, `forCodex`, `withPersonOverrides`, and `applyBaselineActivationAndUpsell`).
       ONLY if `!options.budgetState?.timedOut`, call
       `tddGate.recordAllowedTestEdits(input, out, { patchedEdits, env })`, which parses `out` in
       `try/catch` (failing closed on malformed JSON), returns early if `out` is `block`/`deny`/`ask`,
       gates strictly on recognized edit tools, resolves canonical `repoRoot` per edit, checks
       `resolveTddMode !== 'off'`, and calls `recordTddTestEdit` for `'test'` targets.
       (`timeoutVerdict` does NOT call `recordAllowedTestEdits`, so an incomplete timed-out
       check never unlocks source edits.)

PostToolUse / PostToolUseFailure (observeToolResult in bin/cli.js)
  - Best-effort: call `tddGate.recordTddToolResult(input, { env })`:
     * Rejects failed edit events: if `hook_event_name === 'PostToolUseFailure'` or
       `tool_response?.is_error === true` on an edit tool, return without recording.
     * Resolves `sessionId = resolveSessionKey(input, { env })`.
     * Matches tool names case-insensitively (`/^bash|shell$/i`) so lowercase `bash` events work.
     * For `Bash`/`Shell`/`bash`: resolves canonical `repoRoot` via `resolveBashRepoRoot(command, baseCwd)`;
       validates test-runner execution (rejecting interrupts, shell/interpreter startup failures,
       and chained `cd ... &&` / pre-runner failures on `PostToolUseFailure`); if
       `resolveTddMode({ repoRoot, env }) !== 'off'` and `isTestRunnerCommand(command)` passes,
       calls `recordTddTestRun({ sessionId, repoRoot, command, env })`.
     * For edit tools (`PostToolUse` only): expands via `extractEditTargets` and calls
       `recordTddTestEdit` idempotently.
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
     5. Admin override wrapper (`withPersonOverrides`): `[GATE:tdd-gate]` blocks flow through `withPersonOverrides` in `evaluateGateCheck`, honoring dashboard one-time allows and rule disables.

2. **Canonical Repo & Path Resolution (`resolveRepoRoot` & `classifyTargetPath`)**:
   - **Realpath canonicalization:** `canonicalPath(p)` resolves symlinks via `fs.realpathSync` (walking up to the deepest existing ancestor for not-yet-created files so `/tmp/...` vs `/private/tmp/...` on macOS never splits `${sessionId}::${repoRoot}` keys or breaks `path.relative(repoRoot, absPath)`).
   - **Repo root walk (`resolveRepoRoot(targetPath, cwd)`):** Walks upward from `canonicalPath(path.dirname(absTargetPath))` (or `canonicalPath(cwd)`) looking ONLY for `.git` OR `.thumbgate/skill-packs/tdd-gate.json` (never bare `.thumbgate/`, and explicitly excluding `canonicalPath(os.homedir())` when checking `.thumbgate/skill-packs/tdd-gate.json` so `$HOME/.thumbgate` never captures non-git subdirectories under `$HOME`!). When no marker exists (e.g., extracted archives or non-git workspaces under `$HOME`), falls back to `canonicalPath(cwd)` if `absTargetPath` is inside `canonicalPath(cwd)` (otherwise `canonicalPath(path.dirname(absTargetPath))`). Both `enableTddGate` and `disableTddGate` default `cwd = process.cwd()` when `cwd === undefined` (throwing `TypeError` if defined and non-string/empty) and normalize `repoRoot = resolveRepoRoot(null, cwd)` before writing/removing `.thumbgate/skill-packs/tdd-gate.json` (marker JSON schema: `{ mode, enabled: true, updatedAt }`; return shape: `{ enabled, mode, repoRoot, markerPath }`).
   - **Relative path check:** Compute `relPath = path.relative(realRepoRoot, realAbsPath)` in POSIX form. Only paths inside `realRepoRoot` (where `relPath` does not start with `..` and is not absolute) participate in repo-relative directory checks; external paths outside `realRepoRoot` only match explicit test filename patterns, never `/tmp/tests/helper.js`.
   - **Check `non-source` BEFORE `test`:**
     - Docs/config/metadata extensions & root dirs: `.md`, `.mdx`, `.txt`, `.rst`, `.adoc`, `.json`, `.yaml`, `.yml`, `.toml`, `.ini`, `.lock`, `.env*`, `.changeset/`, `.claude/`, `.cursor/`, `.thumbgate/`, `Dockerfile*`, `Makefile`, `LICENSE*`.
     - `docs/` and `.github/`: exempt ONLY when the file has a non-code/config extension (`.md`, `.mdx`, `.txt`, `.rst`, `.adoc`, `.yml`, `.yaml`, `.json`, `.toml`, `.png`, `.svg`), so `docs/examples/app.js` and `.github/scripts/release.js` are still treated as code!
     - Tool config files: JS/TS config filenames matching `/\.(?:config|rc)\.(?:js|mjs|cjs|ts|mts|cts)$/i` ONLY at repo root (`!relPath.includes('/')`) OR matching known test/build tool config basenames (`jest`, `vitest`, `playwright`, `cypress`, `eslint`, `prettier`, `babel`, `vite`, `webpack`, `rollup`, `tsup`, `tailwind`, `postcss`, `next`, `nuxt`, `astro`, `svelte`, `tsconfig`, `mocha`, `ava`), so `src/db.config.ts` and `src/app.config.js` remain `'source'`.
     - Editing `tests/README.md` or `tests/fixtures/sample.json` classifies as `'non-source'` (allowed, does **not** unlock source edits).
   - **Check `test` next (restricted to recognized code extensions):**
     - Recognized code extensions `CODE_EXT_RE`: `(?:js|mjs|cjs|ts|tsx|jsx|mts|cts|py|go|rs|java|kt|rb|php|c|cc|cpp|h|hpp|cs|swift|sh|bash|zsh|sql|vue|svelte|astro|scala|dart|ex|exs)`.
     - Test directory patterns under repo root: `(?:^|\/)__tests__\/.*\.` + `CODE_EXT_RE` + `$` (at any depth, e.g. `src/__tests__/foo.ts`), OR repo-top / monorepo-package test directories `^(?:(?:packages|apps|libs)\/[^/]+\/)?(?:tests?|spec|specs|e2e|integration)\/.*\.` + `CODE_EXT_RE` + `$` — never matching `src/integration/stripe.ts` or `app/spec/schema.ts` unless the filename matches test filename patterns below!
     - Test filename patterns (any depth): `\.(?:test|spec|e2e|integration)\.` + `CODE_EXT_RE` + `$` (never `.test.snap`), `_test\.(?:go|py|rs|rb|ts|tsx|js|jsx|mjs|cjs|exs)$`, `(?:^|\/)test_[^/]+\.py$`, `(?:^|\/)[^/]+(?:Test|Tests|Spec)\.(?:java|kt|cs|swift)$`.
   - **Check `source`:**
     - Any file matching `CODE_EXT_RE` not classified as `non-source` or `test`. Other non-code assets (`.css`, `.svg`, `.png`, `.snap`) and `.ipynb` Jupyter notebooks (`NotebookEdit`, intentionally treated as exploratory/analysis artifacts rather than production modules in v1) return `'non-source'`.
   - **`apply_patch` & `MultiEdit` rule:**
     - Shared `extractEditTargets(input, patchedEditsFn)` strictly gates on `EDIT_TOOL_NAMES` (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `WriteFile`, `edit_file`, `write_file`, `apply_patch`), uses `patchedEditsFn(input)` (which expands both `apply_patch` and `MultiEdit` `toolInput.edits[]`), and extracts `file_path || path || filePath || target_path || notebook_path`.
     - If an unparseable `apply_patch` fallback has no extractable file path, `tdd-gate` fails open for that unparseable shape (leaving safety checks to `gatesEngine`).
     - Otherwise, if any target in the call classifies as `'source'` and `(sessionId, repoRoot)` has neither a prior test edit nor a prior test run, the entire call is flagged/blocked—even if the same `apply_patch` or `MultiEdit` also touches a test file (write or run the test first, then edit source).
     - In `warn` mode, emit at most one warning and one `recordWarnOnlyFire('tdd-gate')` increment per tool call.

3. **Quote-Aware Test-Runner Command Detection (`isTestRunnerCommand` & `resolveBashRepoRoot`)**:
   - Split shell commands using a single-pass quote- and escape-aware scanner: track `'...'`, `"..."`, `\` escapes outside `'...'`, and `$(...)`/backtick depth so operators (`&&`, `||`, `;`, `|`, `\n`) *inside* quotes (e.g. `echo "status && npm test"`, `git commit -m "fix; pytest fails"`, `grep -E "jest|vitest" package.json`) stay inside the command's arguments and NEVER split into fake segments.
   - Track `cd <dir>` sequentially across segments (resolving relative paths against the running `cwd`, starting from `input.cwd || process.cwd()`). Do **not** carry `git -C <dir>` across `&&`/`;` segments (`git -C ../repo-b status && npm test` runs `npm test` in `repo-a`, not `repo-b`!). On the matching test-runner segment itself, honor `--prefix <dir>` / `--prefix=<dir>` / `-C <dir>` / `--dir <dir>` / `--cwd <dir>` for `npm`/`pnpm`/`yarn`, then canonicalize with `resolveRepoRoot(null, effectiveCwd)`.
   - Strip leading `cd <dir>`, `sudo`, `command`, `time`, `nohup`, `env` (including `-i` and `-u <var>` and `VAR=val`), `timeout <dur>`, and POSIX inline assignments (`[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)`). Also strip mid-command `--prefix <dir>` / `--prefix=<dir>` / `-C <dir>` / `--dir <dir>` / `--cwd <dir>` between `npm`/`pnpm`/`yarn` and `test` / `run test` so `npm --prefix ../repo-b test` matches and attributes to `repo-b`.
   - Reject non-executing inspection/dry-run flags anywhere in the runner segment (`--help`, `-h`, `--version`, `-V`, `--no-run`, `--list-tests`, `--collect-only`, `--show-config`, `--dry-run`) so `pytest --version` or `cargo test --no-run` never unlocks source edits.
   - Recognized command-position runners (`npx`/`pnpx`/`bunx` optional):
     `node --test`, `npm test`, `npm t`, `npm run test(?::[\w:-]+)?`, `pnpm test`, `pnpm run test(?::[\w:-]+)?`, `yarn test`, `bun test`, `pytest`, `python3? -m (?:pytest|unittest)`, `vitest`, `jest`, `mocha`, `ava`, `cargo test`, `go test`, `rspec`, `phpunit`, `mvn test`, `gradle test`, `dotnet test`.
   - On `PostToolUseFailure`:
     - Inspect payload fields: `exitCode = Number(input.exitCode ?? input.exit_code ?? input.tool_response?.exitCode ?? input.tool_response?.exit_code)`, `isInterrupt = Boolean(input.is_interrupt || input.tool_response?.is_interrupt)`, and combined text from `[input.error, input.stderr, input.tool_response?.stderr, input.tool_response?.stdout, input.tool_response?.error]`.
     - Reject interrupts (`isInterrupt === true`), shell/interpreter startup failures (`exitCode === 126 || exitCode === 127` or `exitCode === 4` for `pytest`), anchored shell startup errors (`/^(?:ba|z|da|k)?sh: .*?(?:command not found|No such file or directory|Not a directory|Permission denied)/m`), Python missing entry-file (`/can't open file '.*No such file or directory/i`), npm missing script (`/Missing script:\s*["']?test["']?/i`), yarn missing script (`/error Command ["']?test["']? not found/i`), `node --test` missing target (`/Could not find\b/i`), and `pytest` missing target (`/ERROR:\s*file or directory not found/i`).
     - Reject chained `&&` failures where ANY segment before the test runner (including `cd <dir> && ...`!) precedes `&&` on `PostToolUseFailure` (`cd /bad-dir && npm test` or `npm run lint && npm test` never unlocks on `PostToolUseFailure`; only unlock on `PostToolUseFailure` when the test runner is the very first segment or preceded only by `;` / `||` or inline env setup).

4. **Per-Session Sharded State Storage, Locking & Repo Isolation**:
   - Session ID resolved identically in `gate-check-core.js` and `observeToolResult()` via `resolveSessionKey(input, { env })`.
   - State path: when `env.THUMBGATE_TDD_STATE_PATH` is set, use that exact file path; otherwise shard per session at `path.join(stateDir, 'tdd-gate', sessionFilename(sessionId))` where `sessionFilename` builds `session-${safePrefix}-${sha256(sessionId).slice(0, 12)}.json` (capped <= 80 chars, zero `ENAMETOOLONG` and zero cross-session collisions!), and `stateDir` resolves `THUMBGATE_STATE_DIR`, `XDG_STATE_HOME/thumbgate`, `CODEX_SANDBOX` (`path.join(os.tmpdir(), 'thumbgate')`), or `HOME/.thumbgate`.
   - Each per-session file stores `{ repos: { [realRepoRoot]: { testWrittenAt, testFile, testRunAt, testCommand, updatedAt } } }`, bounded to 100 repo entries (evicting oldest `updatedAt`).
   - Writes acquire a per-session lockfile (`<statePath>.lock` via `O_CREAT | O_EXCL`) using a non-spinning `Atomics.wait` sleep loop capped at 50ms total (cleaning stale locks >5s old; if still contended after 50ms, logs a stderr contention warning and falls back to an atomic temp-file + `renameSync` write so a valid test unlock is never silently dropped), always unlinking `.lock` in `finally` when acquired.
   - Opportunistically prune `session-*.json` files and orphaned `.lock` files in `<stateDir>/tdd-gate/` older than 14 days (capped at 200 files checked per cleanup) so session files never grow unboundedly.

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
   - Preserve `...(p.gateId ? { gateId: p.gateId } : {})` in `listSkillPacks()` and `registerSkillPack()`.
   - Validate `options.mode` (`'block'` or `'warn'`, throwing `RangeError` on invalid values) and `options.cwd` (non-empty string if defined, throwing `TypeError` otherwise) in `enableTddGate` and **before** `registerPreventionRules` in `installSkillPackRules` (so invalid arguments never mutate `contextfs`).
   - Update `installSkillPackRules(name, options = {})`: when `name === 'tdd-gate'` and `options.cwd` is supplied, call `require('./tdd-gate').enableTddGate({ cwd: options.cwd, mode: options.mode || 'block' })` and return `{ ...result, tddGateEnabled: true, mode }`. If `options.cwd` is omitted for `'tdd-gate'`, return `{ ...result, tddGateEnabled: false, warning: 'Pass { cwd } or set THUMBGATE_TDD_GATE=1 to enable repo-scoped TDD enforcement.' }` without mutating `process.cwd()`.

6. **Self-Protection (`scripts/gates-engine.js`)**:
   - Do **not** add these paths to `LEARNED_RULE_STORE_FILE` (whose bare-filename check in `isSelfProtectConfigPath` would match `config/skill-packs/*.json`).
   - Instead, add explicit anchored clauses to `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR_ARG`, and `isSelfProtectConfigPath`:
     - Target & `isSelfProtectConfigPath`: `(?:^|\/)\.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json$` and `(?:^|\/)(?:tdd-gate\/session-[^/\s'";|]+\.json|tdd-gate-state\.json)(?:\.lock)?$`.
     - Command pattern: `\.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json\b`, `\b(?:tdd-gate\/session-[^/\s'";|]+\.json|tdd-gate-state\.json)(?:\.lock)?(?![\w.-])`, an unanchored inline-script clause `\.thumbgate(?:-compat)?\/(?:skill-packs|tdd-gate)(?:\/\*?)?(?=$|[\s;|&"'])`, plus state-dir wipe protection matching braced/unbraced `(?:\$\{?THUMBGATE_STATE_DIR\}?|\$\{?THUMBGATE_TDD_STATE_PATH\}?|\$\{?XDG_STATE_HOME\}?\/thumbgate|\$\{?TMPDIR\}?\/thumbgate|(?:\/private)?\/tmp\/thumbgate|\/var\/folders\/[^\s'";|]+\/thumbgate)(?:\/tdd-gate)?\/?(?:\*)?(?=$|[\s;|&"'])`.
     - `LEARNED_RULE_STORE_DIR_ARG`: keep subdirectory group optional (`\.thumbgate(?:-compat)?(?:\/(?:projects(?:\/[^/\s]+)?|skill-packs|tdd-gate))?`) so bare `rm -rf .thumbgate`, `rm -rf .thumbgate/skill-packs`, `rm -rf ~/.thumbgate/tdd-gate`, `rm -rf "$HOME/.thumbgate/tdd-gate/*"`, and `mv ~/.thumbgate/tdd-gate /tmp/off` are all blocked!
     - Dynamic custom path protection: inside `scripts/gates-engine.js`, add helper `buildSelfProtectConfigPatterns(env = process.env)` returning `{ targetPattern, commandTargetPattern }`. When `env.THUMBGATE_TDD_STATE_PATH` or `env.THUMBGATE_STATE_DIR` is set, dynamically augment `SELF_PROTECT_CONFIG_TARGET_PATTERN` and `SELF_PROTECT_CONFIG_COMMAND_PATTERN` with escaped literal regex clauses covering both raw and `fs.realpathSync`-canonicalized forms—with and without leading `/` (so `normalizePosix`-stripped `affectedFiles` match)—for `<THUMBGATE_TDD_STATE_PATH>(?:\\.lock)?` and `<THUMBGATE_STATE_DIR>/tdd-gate(?:/.*)?`. Use `buildSelfProtectConfigPatterns()` exclusively inside `matchSelfProtectHardFloor` when `gate.id === 'self-protect-config'` (never `self-protect-hooks-disable`) and inside `isSelfProtectConfigPath(filePath)` so `Edit`, `Write`, `MultiEdit`, `apply_patch`, `Bash` mutations, and `Bash` `apply_patch <<` heredocs are all blocked uniformly when `THUMBGATE_TDD_STATE_PATH=/tmp/custom.json` or `THUMBGATE_STATE_DIR=/tmp/custom-state` is configured.
     - Export `rememberDeniedCall` in `scripts/gates-engine.js` `module.exports` so `gate-check-core.js` can record hard-floor denies on the early-return path.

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

### Alternative D: Re-arm TDD gate after every commit or source edit

*   **Pros:** Forces a new test before every subsequent edit cycle across a long session.
*   **Cons:** Requires tracking git HEAD/commit transitions or per-file dirty state across tools, overlapping with `sequence-guard.js` commit-time verification and causing friction when refactoring across multiple source files after a failing test is already written.
*   **Reason for Rejection:** Rejected for v1: session-long unlock once a test is written or run enforces the initial red-before-green habit while leaving commit-time verification to `sequence-guard.js`.

## Risks & Mitigations

*   **Self-protection bypass / state forgery:** An agent could try to edit or delete `.thumbgate/skill-packs/tdd-gate.json`, `.thumbgate/skill-packs/`, or sharded `tdd-gate` state files (including custom `THUMBGATE_TDD_STATE_PATH` / `THUMBGATE_STATE_DIR` paths).
    *   *Mitigation:* Anchored + unanchored clauses in `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR_ARG`, and dynamic path checks in `isSelfProtectConfigPath` / `doesSegmentMutateProtectedTarget` (`scripts/gates-engine.js`) block edits, moves, inline script wipes, and directory deletions across `HOME/.thumbgate`, `XDG_STATE_HOME`, `TMPDIR`/`CODEX_SANDBOX`, `THUMBGATE_STATE_DIR`, and `THUMBGATE_TDD_STATE_PATH`.
*   **Host hook coverage for red-phase test runs:** `CODEX_HOOKS` in `scripts/auto-wire-hooks.js` omits `PostToolUseFailure`, `CURSOR_LOOP_HOOKS` routes `preToolUse` to `--shell-only`, and Gemini/Antigravity/Forge lack post-tool shell hooks.
    *   *Mitigation:* `observeToolResult` unlocks on both `PostToolUse` and `PostToolUseFailure` (Claude Code), and on passing `PostToolUse` test runs (Codex). On hosts without `PostToolUseFailure` or post-shell hooks, writing/editing the test file first via `PreToolUse` still unlocks subsequent source edits cleanly. Cursor is explicitly out of scope in v1.
*   **Test-edit recording in `PreToolUse` vs `PostToolUse`:** Because `OBSERVE_TOOL_MATCHER` in `scripts/auto-wire-hooks.js` does not attach `PostToolUse` to `Edit`/`Write`, test-file edits record in `evaluateGateCheck` (only when `!budgetState.timedOut` and final verdict excludes `block`/`deny`/`ask`). If a user manually declines a host UI permission prompt on an allowed test edit, that test edit could still record.
    *   *Mitigation:* Recording runs only on recognized edit tools after all ThumbGate blocking/asking wrappers pass, and `Bash` test runs never record in `PreToolUse` (only in `PostToolUse`/`PostToolUseFailure`). `PostToolUseFailure` on edit tools is rejected.
*   **`Bash` file-mutation vectors & arbitrary runner path args (v1 scope):** Shell redirections (`cat > src/app.js`, `sed -i`), heredoc `apply_patch <<`, and target-scoped commands without `cd`/`--prefix` (e.g. `pytest /other/repo/tests/` run from `repo-a`'s `cwd` will attribute and unlock `repo-a` as a v1 cross-repo false-unlock boundary) are outside v1 enforcement/attribution.
    *   *Mitigation:* Documented explicitly in `Non-Goals` and `Risks & Mitigations`; sequential `cd`, and `--prefix`/`-C`/`--dir`/`--cwd` flags on `npm`/`pnpm`/`yarn` are resolved accurately (`git -C` is scoped strictly to `git`).
*   **Hook timeout & shadow-mode precedence:** On hook timeout (>4000ms), `evaluateGateCheckBudgeted` delegates to `timeoutVerdictInner`, which only checks `evaluateBlockingFloor` (where `tdd-gate` is absent), so `tdd-gate` fails open on timeout unless `timeoutMustDeny` triggers, and `recordAllowedTestEdits` never runs after timeout. Under `THUMBGATE_GOVERNANCE_MODE=simulation|batch`, `tdd-gate` downgrades to `'warn'` unless `THUMBGATE_TDD_GATE=1` explicitly forces `'block'`.
*   **Session-long unlock & lock contention:** Once a test is written/run in `(session, repo)`, source edits in that session stay unlocked across commits (commit verification stays enforced by `sequence-guard.js`). Per-session state sharding + 14-day TTL pruning eliminates cross-session lock contention and unbounded disk growth; intra-session lock acquisition uses `Atomics.wait` capped at 50ms and falls back to an atomic `renameSync` write rather than silently dropping unlocks.

## Non-Functional Requirements

*   **Performance & Latency:** Zero subprocess spawns inside `tdd-gate.js` (`fs.existsSync` directory walk + bounded per-session JSON read/write with 50ms `Atomics.wait` lock cap, <2ms typical).
*   **Security & Privacy:** Never records file contents or env vars in state JSON—only session key, canonical repo root, timestamps, and relative test path / runner name.
*   **Rollout & Rollback:** Off by default unless opted in via env or repo pack install; instant rollback via `THUMBGATE_TDD_GATE=0`, `disableTddGate({ cwd })` (note: `disableTddGate` removes `.thumbgate/skill-packs/tdd-gate.json` enforcement while leaving `contextfs` advisory prevention rules), or `thumbgate unblock tdd-gate`.

## Files

Create or modify exactly these files:

1.  `scripts/tdd-gate.js` (Create): Core TDD per-session state store (with 14-day opportunistic TTL pruning), canonical repo/path/command classifiers, opt-in mode resolver, `extractEditTargets`, `evaluateTddPreToolUse`, `recordAllowedTestEdits`, `recordTddToolResult`, `recordTddTestEdit`, `enableTddGate`, and `disableTddGate`.
2.  `scripts/skill-packs.js` (Modify): Add `tdd-gate` to `BUILTIN_PACKS`, preserve `gateId` in `listSkillPacks()` and `registerSkillPack()`, and wire `enableTddGate` in `installSkillPackRules` when `options.cwd` is supplied (validating `options.mode` and `options.cwd` before `contextfs` writes, warning when `cwd` omitted).
3.  `scripts/gates-engine.js` (Modify): Protect `.thumbgate/skill-packs/*.json`, `.thumbgate/skill-packs` and `.thumbgate/tdd-gate` directory args (while keeping bare `.thumbgate` blocked), `tdd-gate/session-*.json(.lock)`, `tdd-gate-state.json(.lock)`, inline script wipes, and dynamic `THUMBGATE_TDD_STATE_PATH`/`THUMBGATE_STATE_DIR` targets via `buildSelfProtectConfigPatterns()` inside `matchSelfProtectHardFloor` (strictly for `gate.id === 'self-protect-config'`) and `isSelfProtectConfigPath`; export `rememberDeniedCall`.
4.  `scripts/gate-check-core.js` (Modify): Expand `MultiEdit` `edits[]` grouped per file (preserving `tool_name: 'MultiEdit'`) in `patchedEdits(input)`, wire `tdd-gate` evaluation before `judgeEachFile`/`gatesEngine.runAsync` (running `runHardFloor` first on blocks where `'deny'` preempts and calls `rememberDeniedCall` while `'ask'` does not, recording `recordStat` + `probe-storm-gate`, pushing warnings before `withWarnings`), and call `recordAllowedTestEdits` on the final non-timed-out output of `evaluateGateCheck`.
5.  `bin/cli.js` (Modify): Call `tdd-gate.recordTddToolResult(input)` inside `observeToolResult()`.
6.  `tests/tdd-gate.test.js` (Create): Unit and integration tests covering rule pack discovery/installation, path/command classification (including `src/integration/` vs `tests/` / `src/__tests__/`, `docs/` JS files, `src/db.config.ts` vs `jest.config.js`, `*_test.exs`), non-git `$HOME` isolation & `cwd` fallback, macOS symlink/realpath normalization, quote-aware splitting, non-executing flags (`pytest --version`), `npm --prefix` & sequential `cd` vs `git -C` isolation, blocking before test + retry succeeding after test, red-test (`ENOENT` inside test) vs shell/yarn/node/pytest startup-error & `cd &&` `PostToolUseFailure`, `sequence-state.json` staying clean on blocked edits, `Read` non-edit non-unlock, `MultiEdit` & `apply_patch` mixed-file blocking, `overriddenByOwner` + `withPersonOverrides` + `THUMBGATE_HOTFIX_BYPASS`, timeout non-unlock, self-protection (including `rm -rf .thumbgate/skill-packs`, `node -e` inline wipe, `rm -rf ~/.thumbgate/tdd-gate`, `$TMPDIR/thumbgate`, and custom `THUMBGATE_TDD_STATE_PATH`), `gate-check-core`, and `observeToolResult`.
7.  `.changeset/tg-13-tdd-gate-pack.md` (Create): Patch changeset for `thumbgate`.

## Detailed Implementation Plan

### 1. `scripts/tdd-gate.js` (Create)

- `canonicalPath(p)`: resolves symlinks via `fs.realpathSync`, walking up to deepest existing ancestor if `p` does not exist yet.
- `resolveRepoRoot(targetPath, cwd)`: walks up from `canonicalPath(path.dirname(targetPath))` (or `canonicalPath(cwd)`) looking ONLY for `.git` or `.thumbgate/skill-packs/tdd-gate.json` (never bare `.thumbgate/`, and excluding `canonicalPath(os.homedir())` for `.thumbgate/skill-packs/tdd-gate.json`); if none exists, falls back to `canonicalPath(cwd)` when `absTargetPath` is inside `canonicalPath(cwd)` (else `canonicalPath(path.dirname(absTargetPath))`).
- `resolveBashRepoRoot(command, baseCwd)`: scans quote-aware shell segments left-to-right tracking `cd <dir>` sequentially (ignoring `git -C <dir>` outside the `git` command itself), plus `--prefix`/`-C`/`--dir`/`--cwd <dir>` on the test-runner segment, then calls `resolveRepoRoot(null, effectiveCwd)`.
- `classifyTargetPath(filePath, repoRoot)`: canonicalizes both paths, computes repo-relative path, checks `non-source` (docs/config, restricting `docs/`/`.github/` to non-code/config extensions and `*.config.*`/`*.rc.*` to repo root or known tool config names) before `test` (`__tests__/` at any depth, top-level/monorepo test dirs, or test filename patterns including `*_test.exs` with `CODE_EXT_RE`; external paths filename-only), then `source`.
- `isTestRunnerCommand(command)`: quote/escape-aware scanner + wrapper/inline-env/`env -i`/`env -u`/`timeout`/package-manager flag stripping + non-executing flag rejection matching command-position test runners.
- `extractEditTargets(input, patchedEditsFn)`: strictly filters to recognized edit tool names (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `WriteFile`, `edit_file`, `write_file`, `apply_patch`), uses `patchedEditsFn` (expanding `apply_patch` and `MultiEdit` `toolInput.edits[]`), and extracts `file_path || path || filePath || target_path || notebook_path`.
- `resolveTddMode({ repoRoot, env, gatesEngine })`: follows exact precedence (`THUMBGATE_TDD_GATE=0|off` -> env/hard-block-opt-in/repo-marker -> governance simulation/batch downgrade -> `overriddenByOwner('tdd-gate')` downgrade).
- `enableTddGate({ cwd, mode = 'block' })` and `disableTddGate({ cwd })`: default `cwd = process.cwd()` when `cwd === undefined` (throw `TypeError` if defined and non-string/empty), validate `mode` (`'block' | 'warn'`), resolve `repoRoot = resolveRepoRoot(null, cwd)`, write `{ mode, enabled: true, updatedAt }` to or remove `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json`, and return `{ enabled, mode, repoRoot, markerPath }`.
- `evaluateTddPreToolUse({ input, edits, cwd, sessionId, env, gatesEngine })`: evaluates canonicalized edit targets once per tool call; returns `{ ok: true, mode }` or `{ ok: false, mode, gate: 'tdd-gate', filePath, reason }`.
- `recordTddTestEdit({ sessionId, repoRoot, filePath, env })` & `recordTddTestRun({ sessionId, repoRoot, command, env })`: locked atomic JSON state updates in per-session sharded file `tdd-gate/session-<safePrefix>-<hash12>.json` (or `env.THUMBGATE_TDD_STATE_PATH` when set), bounded to 100 repo entries with 50ms `Atomics.wait` lock cap + atomic `renameSync` fallback on contention + 14-day opportunistic TTL pruning.
- `recordAllowedTestEdits(input, finalJsonOutput, { patchedEdits, env })`: parses `finalJsonOutput`; if not `block`/`deny`/`ask`, records `'test'` edit targets when `resolveTddMode` is active.
- `recordTddToolResult(input, { env } = {})`: matches tool names case-insensitively (`/^(?:bash|shell)$/i`), ignores failed edit tools (`hook_event_name === 'PostToolUseFailure'` or `tool_response?.is_error === true`), rejects interrupts, startup failures (`126`/`127`, `pytest` exit `4`, anchored shell/npm/yarn/node/python/pytest startup errors), and chained `&&` pre-runner failures on `PostToolUseFailure`; records test runs (and `PostToolUse` edit test writes) when `resolveTddMode({ repoRoot, env }) !== 'off'`.

### 2. `scripts/skill-packs.js` (Modify)

- Add `tdd-gate` to `BUILTIN_PACKS` with `gateId: 'tdd-gate'`, `triggers`, `rules`, and `packTemplate`.
- Preserve `...(p.gateId ? { gateId: p.gateId } : {})` in `listSkillPacks()` and `registerSkillPack()`.
- In `installSkillPackRules(name, options = {})`, validate `options.mode` (`'block' | 'warn'`) and `options.cwd` BEFORE `registerPreventionRules(...)`; when `name === 'tdd-gate'`, call `enableTddGate` if `options.cwd` is supplied, else return `{ ...result, tddGateEnabled: false, warning }`.

### 3. `scripts/gates-engine.js` (Modify)

- Add explicit anchored + unanchored clauses for `.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json`, `\.thumbgate(?:-compat)?(?:\/(?:projects(?:\/[^/\s]+)?|skill-packs|tdd-gate))?` (optional subdir preserved), `tdd-gate\/session-[^/\s'";|]+\.json(?:\.lock)?`, `tdd-gate-state\.json(?:\.lock)?`, and state-dir wipes to `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR_ARG`, and `isSelfProtectConfigPath`.
- Add `buildSelfProtectConfigPatterns(env = process.env)` combining static patterns with escaped raw/canonical (leading-`/` and stripped) patterns for `env.THUMBGATE_TDD_STATE_PATH` and `env.THUMBGATE_STATE_DIR` (`tdd-gate` subpath), and apply it inside `matchSelfProtectHardFloor` exclusively when `gate.id === 'self-protect-config'` and inside `isSelfProtectConfigPath`.
- Export `rememberDeniedCall` in `module.exports`.

### 4. `scripts/gate-check-core.js` (Modify)

- Expand `MultiEdit` `toolInput.edits[]` inside `patchedEdits(input)` grouped by resolved path (`edit.file_path || edit.path || edit.filePath || edit.target_path || toolInput.file_path || ...`), preserving `tool_name: 'MultiEdit'` with `tool_input: { ...toolInput, file_path: file, edits: parts }`, returning `[input]` if `edits` is empty/has no paths.
- In `evaluateGateCheckInner`, after `THUMBGATE_HOTFIX_BYPASS === '1'` early exit and before `judgeEachFile`, evaluate `tddGate.evaluateTddPreToolUse` once across `tddGate.extractEditTargets(input, patchedEdits)`.
  - If blocked (`verdict.mode === 'block'`): run `gatesEngine.runHardFloor(edit)` across `patchedEdits(input)` first; if any returns a `'deny'`/`'block'` verdict, pick `floorOutput = strictest(denyFloorOutputs)`, call `gatesEngine.rememberDeniedCall(input, floorOutput)`, and return `floorOutput`. Otherwise build `tddDeny = denyOutput('[GATE:tdd-gate] ' + verdict.reason)`, call `gatesEngine.recordStat('tdd-gate', 'block', null, { toolName, toolInput })`, pass through `probe-storm-gate` (`observe` + `apply`), and return.
  - If warned (`verdict.mode === 'warn'`): push warning onto `warnings` and call `gatesEngine.recordWarnOnlyFire('tdd-gate')` once before `withWarnings(await judgeEachFile(...), warnings)`.
- In `evaluateGateCheckBudgeted`, create `budgetState = { timedOut: false }` and pass `{ ...options, budgetState }` to `evaluateGateCheck` without mutating caller `options`; in `evaluateGateCheck`, call `tddGate.recordAllowedTestEdits(input, out, { patchedEdits, env })` ONLY when `!options.budgetState?.timedOut` (failing closed on malformed JSON).

### 5. `bin/cli.js` (Modify)

- In `observeToolResult()`, add best-effort `try { require(path.join(PKG_ROOT, 'scripts', 'tdd-gate')).recordTddToolResult(input); } catch (_) { /* best-effort */ }`.

### 6. `tests/tdd-gate.test.js` (Create)

- Full coverage per `Files` item #6 above.

### Verification Plan

*   **Unit & Integration Tests:** `node --test tests/tdd-gate.test.js tests/metaclaw-features.test.js tests/gate-check-core.test.js` (`metaclaw-features.test.js` verifies `scripts/skill-packs.js` built-in pack invariants).
*   **Changeset Gate:** `node scripts/changeset-check.js --base origin/main` (verifies `.changeset/` entry for release-relevant `scripts/` and `bin/` edits).
*   **Design Review Gate:** `node scripts/design-review-gate.js check --base origin/main` (verifies `GO` stamp and review report integrity across protected gate paths).

--------------------------------------------------------------------------------

*Drafted with EGM*

<!-- design-review
verdict: GO
doc_sha256: f06fcb711cd19a576a53b9dcfeec9aa45745607e1dacb0e86e5da458e718b685
author_run: 919436ae-824d-40eb-a3ae-5a96ab9c46c1
stamped_at: 2026-12-28T12:35:15Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-28-tdd-gate-pack/comprehension.md
report_sha256 comprehension: 77ab2a2d6df7169957e5763a33c3e77c170980439e3d361c7d102a7dd781ace8
review adversarial: docs/designs/reviews/2026-12-28-tdd-gate-pack/adversarial.md
report_sha256 adversarial: 5cb4cc3d032ab81dd3ed51f2e00106c9731f3ffb6160a32e57e022fe5f2f943d
review readiness: docs/designs/reviews/2026-12-28-tdd-gate-pack/readiness.md
report_sha256 readiness: 81cddfaa1d8a8e6491948f7103fdc0fb0f23a9eddceebd73b380b6ef77e2ec91
-->
