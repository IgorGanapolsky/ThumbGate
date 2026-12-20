# TG-13: TDD Gate as Built-in Rule Pack

*   **Author:** Antigravity (CTO session `antigravity-tg-13`)
*   **Status:** Proposed
*   **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

Agents routinely jump straight to editing production code without writing or running a test first, producing untested changes and guess-fix loops. ThumbGate already ships built-in skill packs (`scripts/skill-packs.js`, `config/skill-packs/`) and PreToolUse/PostToolUse hook enforcement (`scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `bin/cli.js` `observe-tool-result`). This design adds `tdd-gate` as a built-in rule pack and deterministic PreToolUse/PostToolUse gate that blocks production source edits until the session has recorded at least one test write/edit or test run within the active window (Red before Green).

## The Problem

1. ThumbGate's `BUILTIN_PACKS` (`stripe-integration`, `railway-deploy`, `database-migration`, `database-agent-safety`) only inject advisory prevention rules into `contextfs` — none enforce the Superpowers TDD discipline ("no production code without a failing test or test run first") at tool-call time.
2. `hooks/hooks.json` and `scripts/auto-wire-hooks.js` currently limit `OBSERVE_TOOL_MATCHER` (`PostToolUse`) to `Bash|Shell|bash` and `teams.*`, so successful `Edit`/`Write`/`MultiEdit`/`NotebookEdit` calls on test files are not observed by `observe-tool-result`.
3. Adding an always-on block to all sessions would break non-TDD workflows and existing unit tests; the gate must be opt-in via the built-in `tdd-gate` rule pack, project config, or `THUMBGATE_TDD_GATE=1`, fail open on internal errors, and respect `thumbgate unblock tdd-gate`.

## Goals

*   Register `tdd-gate` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) and commit `config/skill-packs/tdd-gate.json` plus L3 reference `config/skill-packs/tdd-gate/references/red-green-cycle.md`.
*   Track per-session test activity (`testsWritten` on successful test-file edits/writes and `testsRun` on passing or failing non-interrupted test commands) in an atomic JSON ledger (`tdd-gate.json`).
*   Block `Edit`, `Write`, `MultiEdit`, and `NotebookEdit` calls targeting production source files when `tdd-gate` is enabled and no test has been written or run in the session within `windowMinutes` (default `120`).
*   Wire `tdd-gate` into `gate-check-core.js`, standalone `hook-pre-tool-use.js`, `bin/cli.js` (`observe-tool-result`), `hooks/hooks.json`, and `scripts/auto-wire-hooks.js`, and expose `node scripts/tdd-gate.js pre|post`.
*   Preserve fail-open safety, zero false blocks on test files or non-source files (`.md`, `.json`, `docs/`, `config/`, `.changeset/`), and standard `admin-override` (`npx thumbgate unblock tdd-gate`).

## Non-Goals

*   Parsing `Bash` commands for inline shell redirection (`cat > src/app.js`) — avoided to prevent false blocks on shell diagnostics and build scripts; file-edit tools (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) are the enforced surface.
*   Validating whether a newly written test actually asserts on the edited symbol or failed for the exact right reason (AST/coverage attribution is out of scope; any test write or test run satisfies the session gate).
*   Enabling `tdd-gate` by default in `DEFAULT_HARD_BLOCK_GATE_IDS` for users who have not activated the rule pack or config flag.

## Critical User Journeys (CUJs)

### CUJ 1: Source edit blocked before test, allowed after Red test write or run

*   **Given**: `tdd-gate` is enabled (`THUMBGATE_TDD_GATE=1`, `config/pr-discipline.json` `tddGate.enabled: true`, `.thumbgate/tdd-gate.json`, or `installSkillPackRules('tdd-gate')`), and the session has no prior test activity.
*   **When**: The agent calls `Edit` on `scripts/feature.js`.
*   **Then**: `PreToolUse` denies the call with `[GATE:tdd-gate]` explaining to write a test or run a test suite first. After the agent writes `tests/feature.test.js` (`PostToolUse` records `testsWritten`) or runs `node --test tests/feature.test.js` (including a failing Red run via `PostToolUseFailure`), a subsequent `Edit` on `scripts/feature.js` is allowed.

### CUJ 2: Docs, configs, and test files remain unblocked

*   **Given**: `tdd-gate` is enabled and the session has no prior test activity.
*   **When**: The agent edits `README.md`, `config/gates/default.json`, `.changeset/foo.md`, or `tests/feature.test.js`.
*   **Then**: `PreToolUse` allows the edit immediately; once the test file edit succeeds (`PostToolUse`), `testsWritten` is recorded so production source edits can proceed.

### CUJ 3: Operator override and fail-open behavior

*   **Given**: `tdd-gate` blocks a source edit in an emergency hotfix.
*   **When**: The operator runs `npx thumbgate unblock tdd-gate --reason "hotfix"` (or sets `THUMBGATE_TDD_GATE=0` / `mode: "warn"`).
*   **Then**: `gate-check-core.js` (`withPersonOverrides`) or `tdd-gate` allows the edit through (with warning when overridden/warn mode). If ledger disk I/O fails, `tdd-gate` fails open.

## Plan (Technical Architecture)

```text
  PreToolUse (Edit/Write/MultiEdit/NotebookEdit)
       │
       ▼
  gate-check-core.js / hook-pre-tool-use.js (standalone) / tdd-gate.js pre
       │
       ├── isEnabled(cwd, env) == false ──► allow
       ├── any target path isSourceFile == false (test or exempt) ──► allow
       ├── ledger[sessionId] has fresh testWritten or testRun ──► allow
       └── otherwise ──► deny ("[GATE:tdd-gate] ...") (overridden by admin-override -> warn/allow)

  PostToolUse / PostToolUseFailure (Bash | Edit | Write | MultiEdit | NotebookEdit)
       │
       ▼
  bin/cli.js observe-tool-result / tdd-gate.js post
       │
       ├── PostToolUse on Edit/Write/MultiEdit/NotebookEdit with isTestFile && !failed ──► record testsWritten
       └── PostToolUse / PostToolUseFailure on Bash with isTestCommand && !interrupted ──► record testsRun
```

### Detailed Implementation Plan

1. **Create `scripts/tdd-gate.js`** (modeled on `scripts/three-strikes-gate.js` and `scripts/reply-discipline-gates.js`):
   - `DEFAULTS = { windowMinutes: 120, mode: 'block' }`.
   - `loadConfig({ projectDir, cwd, env, feedbackDir })`:
     - If `THUMBGATE_TDD_GATE` is `'0'|'false'|'off'`, return `{ ...DEFAULTS, enabled: false }`.
     - Check `THUMBGATE_TDD_GATE` in `('1','true','on')`.
     - Check `config/pr-discipline.json` (`tddGate` object: `enabled`, `windowMinutes`, `mode`).
     - Check `<cwd>/.thumbgate/tdd-gate.json` (`enabled`, `windowMinutes`, `mode`).
     - Check `isSkillPackActive('tdd-gate', { cwd, env, feedbackDir })` via `scripts/skill-packs.js`.
   - `extractTargetPaths(toolName, toolInput)`: extracts `file_path` / `notebook_path` / `edits[].file_path` for `Edit`, `Write`, `MultiEdit`, `NotebookEdit` (case-insensitive tool matching).
   - `isTestFile(filePath)`: matches code files under `tests/`, `test/`, `__tests__/`, `spec/`, `specs/`, `e2e/`, `integration/`, `unit/`, or filenames matching `*.test.<ext>`, `*.spec.<ext>`, `*_test.<ext>`, `test_*.<ext>`, `*Test.<ext>`, `*Tests.<ext>`, `*Spec.<ext>` (for valid code extensions, never `.md`/`.json`/`.txt`).
   - `isSourceFile(filePath)`: returns `false` if empty, `isTestFile(filePath)`, inside exempt dirs (`docs/`, `.changeset/`, `.github/`, `.claude/`, `.cursor/`, `.agents/`, `config/`, `node_modules/`, `dist/`, `build/`, `coverage/`, `vendor/`, `proof/`, `evals/`), or non-source extension; returns `true` for recognized source extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.sh`).
   - `isTestCommand(command)`: recognizes `node --test`, `npm test`, `npm run test*`, `npx jest|vitest|mocha|ava|playwright`, `pnpm test`, `pnpm run test*`, `yarn test`, `bun test`, `pytest`, `python -m pytest|unittest`, `go test`, `cargo test`, `rspec`, `rake test`, `mvn test`, `gradle test`, `./gradlew test`, `dotnet test`, `phpunit`, `mix test`, `swift test`, `ctest` (excluding `--help`/`--version`/`--list` probes). Split compound shell commands on `&&`, `||`, `;` and check segments.
   - `ledgerPath(options)`: resolves `env.THUMBGATE_TDD_LEDGER_DIR || env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || os.homedir(), '.thumbgate', 'pr-discipline')` -> `tdd-gate.json`. Atomic write (`${file}.${pid}.tmp` -> `fs.renameSync`), pruning stale sessions older than `windowMinutes`.
   - `recordResult(payload, options)`: handles `Edit`/`Write`/`MultiEdit`/`NotebookEdit` (`PostToolUse` non-failed -> `testsWritten`) and `Bash` (`PostToolUse` or `PostToolUseFailure` non-interrupted -> `testsRun`).
   - `evaluatePre(payload, options)`: checks `isSourceFile` on extracted paths; if any source file lacks valid fresh `testsWritten` or `testsRun`, returns `{ deny: true, rule: 'tdd-gate', reason }` (or `{ warn: true, rule: 'tdd-gate', reason }` when `mode === 'warn'`).
   - CLI `main(mode, options)`: `pre` / `post` reading stdin JSON, printing Claude Code `PreToolUse` JSON, always failing open on unexpected errors.

2. **Add built-in rule pack to `scripts/skill-packs.js` and `config/skill-packs/`**:
   - Add `'tdd-gate'` to `BUILTIN_PACKS` in `scripts/skill-packs.js`.
   - Add `activeSkillPacksPath`, `setSkillPackActive`, `isSkillPackActive`, `deactivateSkillPack` in `scripts/skill-packs.js` using `resolveFeedbackDir` (from `./feedback-paths`) so `installSkillPackRules('tdd-gate')` persists activation to `<feedbackDir>/active-skill-packs.json`.
   - Commit `config/skill-packs/tdd-gate.json` and `config/skill-packs/tdd-gate/references/red-green-cycle.md`.

3. **Wire hooks & CLI**:
   - `scripts/gate-check-core.js`: in `evaluateGateCheckInner`, call `tdd-gate`'s `evaluatePre` when enabled (returning `denyOutput` on deny or pushing to `warnings` on warn); `withPersonOverrides` handles `thumbgate unblock tdd-gate`.
   - `scripts/hook-pre-tool-use.js`: when `!pairedWithGateCheck()`, evaluate `tdd-gate` `evaluatePre` as part of standalone hook enforcement (and honor `admin-override` if active).
   - `bin/cli.js`: in `observeToolResult()`, invoke `tdd-gate.recordResult(input)` (best-effort, non-blocking).
   - `scripts/auto-wire-hooks.js` and `hooks/hooks.json`: update `OBSERVE_TOOL_MATCHER` to `^(?:Bash|Shell|bash|Edit|Write|MultiEdit|NotebookEdit)$|teams.*(send|reply|post_message)` so `PostToolUse` also observes successful test-file writes/edits.
   - `package.json`: include `scripts/tdd-gate.js` in `files` so `tests/package-boundary.test.js` passes.
   - `docs/guides/anti-babysitting-gates.md`: add `tdd-gate` row and activation instructions.

4. **Tests & Changeset**:
   - `tests/tdd-gate.test.js`: unit & CLI integration tests covering `isTestFile`, `isSourceFile`, `isTestCommand`, opt-in activation (env, config, `installSkillPackRules('tdd-gate')`), blocking source edit before test, allowing after test-file write (`PostToolUse`), allowing after failing Red test run (`PostToolUseFailure`), allowing docs/configs/tests without prior test, `warn` mode, `thumbgate unblock tdd-gate` override, window expiry, `gate-check` + `observe-tool-result` end-to-end subprocess flow, and fail-open behavior.
   - `tests/metaclaw-features.test.js`: assert `'tdd-gate'` exists in `BUILTIN_PACKS` and activates via `installSkillPackRules('tdd-gate')`.
   - `.changeset/tg-13-tdd-gate-rule-pack.md`: patch changeset.

## Alternatives Considered

### Alternative A: Advisory-only prevention rules in `config/skill-packs/tdd-gate.json` without a PreToolUse gate

*   **Pros**: Zero changes to `gate-check-core.js`, `hooks.json`, or `observe-tool-result`.
*   **Cons**: Agents frequently ignore advisory markdown rules when rushing to fix code; fails TG-13's explicit requirement to block source edits with no test written/run first.
*   **Reason for Rejection**: Rejected by author: TG-13 requires an enforcing PreToolUse gate backed by the built-in rule pack.

### Alternative B: Block `Bash` commands as well when no test was run

*   **Pros**: Would also catch `cat > src/app.js` shell redirections.
*   **Cons**: High false-positive risk on read-only checks, git/build commands, and test runners themselves.
*   **Reason for Rejection**: Rejected by author: targeting `Edit`/`Write`/`MultiEdit`/`NotebookEdit` stops the primary agent edit surface cleanly with near-zero false blocks.

## Non-Functional Requirements

*   **Latency**: `tdd-gate` reads at most one small per-session JSON file synchronously (<2ms), keeping `PreToolUse` well within `THUMBGATE_HOOK_BUDGET_MS` (4000ms).
*   **Safety & Rollback**: Opt-in by default; `THUMBGATE_TDD_GATE=0` or `npx thumbgate unblock tdd-gate` disables/lifts enforcement immediately; fails open on I/O or JSON parse errors.
*   **Packaging**: `scripts/tdd-gate.js` and `config/skill-packs/tdd-gate*` are included in the npm package tarball (`package.json` `files`).

## Files

Exact repository paths touched by this change:

*   `scripts/tdd-gate.js`
*   `scripts/skill-packs.js`
*   `scripts/gate-check-core.js`
*   `scripts/hook-pre-tool-use.js`
*   `scripts/auto-wire-hooks.js`
*   `bin/cli.js`
*   `hooks/hooks.json`
*   `config/skill-packs/tdd-gate.json`
*   `config/skill-packs/tdd-gate/references/red-green-cycle.md`
*   `docs/guides/anti-babysitting-gates.md`
*   `package.json`
*   `tests/tdd-gate.test.js`
*   `tests/metaclaw-features.test.js`
*   `.changeset/tg-13-tdd-gate-rule-pack.md`
