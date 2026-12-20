# TG-13: TDD Gate as Built-in Rule Pack

*   **Author:** Antigravity (CTO session `antigravity-tg-13`)
*   **Status:** Proposed (Narrowed design matching `scripts/three-strikes-gate.js` + `scripts/skill-packs.js`)
*   **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

Agents routinely jump straight to editing production source code without writing or running a test first, producing untested changes and guess-fix loops. ThumbGate already ships built-in rule packs in `scripts/skill-packs.js` (`BUILTIN_PACKS`) and opt-in pre-action discipline gates in `scripts/` documented in `docs/guides/anti-babysitting-gates.md` (such as `scripts/three-strikes-gate.js` and `scripts/reply-discipline-gates.js`). This design adds `tdd-gate` as a built-in rule pack in `scripts/skill-packs.js` paired with a standalone, opt-in hook gate `scripts/tdd-gate.js` (`PreToolUse` + `PostToolUse` / `PostToolUseFailure`) that blocks file-edit tool calls targeting production source files until the current project session has recorded at least one test-file write/edit or test-command run within `windowMinutes` (default `120`, Red before Green).

## The Problem

1. ThumbGate's `BUILTIN_PACKS` (`stripe-integration`, `railway-deploy`, `database-migration`, `database-agent-safety`) provide advisory domain rules, with no built-in rule pack or enforcing hook gate for Test-Driven Development ("no production edit without a test written or run first").
2. Turning on an always-on edit block across all sessions would break non-TDD workflows and existing tests; `tdd-gate` must be opt-in (following the `anti-babysitting-gates.md` pattern), tamper-resistant for its own config/ledger files, lock-safe under concurrent tool calls, isolated per project and session, and fail-open on unexpected errors.

## Goals

*   Register `'tdd-gate'` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) so `listSkillPacks()`, `getSkillPack('tdd-gate')`, `matchSkillPacks()`, `installSkillPackRules('tdd-gate')`, and RAG evals expose the TDD rule pack immediately with zero npm bundle file-count growth.
*   Implement `scripts/tdd-gate.js` (`node scripts/tdd-gate.js pre` and `node scripts/tdd-gate.js post`) as a standalone opt-in `PreToolUse` / `PostToolUse` / `PostToolUseFailure` hook gate modeled on `scripts/three-strikes-gate.js`.
*   Block `Edit`, `Write`, `MultiEdit`, `NotebookEdit` (and canonicalized aliases from `scripts/harness-tool-names.js`) targeting production source files when `tdd-gate` is enabled and the session has no fresh test write (`testsWritten`) or test run (`testsRun`) within `windowMinutes` (default `120`).
*   Record test proofs in per-session-and-project ledger files (`<ledgerDir>/tdd-<hash16>.json`) protected by `withFileLedgerLock` (`scripts/file-ledger-lock.js`) and atomic writes, preventing cross-session lock contention and cross-repo leakage.
*   Document `tdd-gate` and its hook configuration in `docs/guides/anti-babysitting-gates.md`, and support `mode: "warn"`, `THUMBGATE_HOTFIX_BYPASS=1`, and `npx thumbgate unblock tdd-gate` (`admin-override.isOverrideActive('tdd-gate')`).

## Non-Goals

*   Modifying `scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `hooks/hooks.json`, `scripts/auto-wire-hooks.js`, `scripts/contextfs.js`, `bin/cli.js`, or `package.json` — kept out of scope so existing default hook pipelines, single-sided harnesses (Cursor/MCP/Gemini/Forge), and npm bundle-size ratchets remain untouched.
*   Parsing `Bash` commands for inline shell file writes (`cat > src/app.js`) — avoided to prevent false blocks on shell diagnostics and test runners.
*   AST or coverage attribution verifying that a test asserts on the exact edited function; any valid test write or test run within the window unlocks production source edits.

## Critical User Journeys (CUJs)

### CUJ 1: Source edit blocked before test, allowed after Red test write or run

*   **Given**: `tdd-gate` is enabled (`THUMBGATE_TDD_GATE=1`, `<cwd>/.thumbgate/tdd-gate.json` `{"enabled": true}`, or `config/pr-discipline.json` `{"enabled": true, "tddGate": {"enabled": true}}`) and wired via `scripts/tdd-gate.js pre|post`, with no prior test activity in the session.
*   **When**: The agent invokes `Edit` / `Write` / `MultiEdit` / `NotebookEdit` (or a canonical alias like `write_file` / `edit_file`) on `scripts/feature.js`.
*   **Then**: `scripts/tdd-gate.js pre` denies the call with `[GATE:tdd-gate] ...` instructing the agent to write a failing test or run a test command first. After the agent writes `tests/feature.test.js` (`post` on `PostToolUse` records `testsWritten`) or runs `node --test tests/feature.test.js` (including a failing Red run via `PostToolUseFailure` or non-zero `PostToolUse` exit code, recording `testsRun`), a subsequent edit to `scripts/feature.js` is allowed.

### CUJ 2: Docs, configs, test harnesses, and test files remain unblocked (while fixtures do not unlock source edits)

*   **Given**: `tdd-gate` is enabled with no prior test activity.
*   **When**: The agent edits `README.md`, `vitest.config.ts`, `config/gates/default.json`, `.changeset/foo.md`, or `tests/feature.test.js`.
*   **Then**: `pre` allows all of them immediately. Only real test files inside the repository (not `tests/fixtures/*`, `__mocks__/*`, or files outside the repo root) record `testsWritten` on `PostToolUse`; editing `tests/fixtures/data.js` does not unlock `scripts/feature.js`.

### CUJ 3: Escape hatches, tamper resistance, and fail-open behavior

*   **Given**: `tdd-gate` is enabled and blocking a production source edit.
*   **When**: The operator runs `npx thumbgate unblock tdd-gate --reason "hotfix"`, sets `THUMBGATE_HOTFIX_BYPASS=1`, sets `THUMBGATE_TDD_GATE=0`, or configures `mode: "warn"`; conversely, if an agent tries to edit `.thumbgate/tdd-gate.json`, `config/pr-discipline.json`, or a ledger file `tdd-<hash16>.json`.
*   **Then**: Overrides/hotfix/warn allow the edit (emitting `additionalContext` when overridden or in `warn` mode); agent edits to `tdd-gate` config or ledger files are denied with `[GATE:tdd-gate]`; and any unexpected I/O or JSON parse error fails open (`{}`).

## Plan (Technical Architecture)

```text
  PreToolUse (Edit | Write | MultiEdit | NotebookEdit)
       │
       ▼
  scripts/tdd-gate.js pre
       │
       ├── !config.enabled OR THUMBGATE_HOTFIX_BYPASS=1 ──► allow ({})
       ├── targets .thumbgate/tdd-gate.json, config/pr-discipline.json, or tdd-*.json ──► deny ([GATE:tdd-gate] tamper guard)
       ├── targetPaths contains 0 production source files (test/exempt/empty) ──► allow ({})
       ├── per-session ledger tdd-<hash16>.json has fresh testsWritten or testsRun ──► allow ({})
       └── otherwise ──►
               mode=='warn' or adminOverride.isOverrideActive('tdd-gate') ──► allow with additionalContext warning
               otherwise ──► deny ("[GATE:tdd-gate] ...")

  PostToolUse (Edit | Write | MultiEdit | NotebookEdit | Bash) / PostToolUseFailure (Bash)
       │
       ▼
  scripts/tdd-gate.js post
       │
       ├── !config.enabled ──► return {} (zero ledger I/O)
       ├── hook_event_name !== 'PostToolUseFailure' && !failed(payload) && Edit-like && isTestFile(path, root) ──► locked append testsWritten
       └── Bash && isTestCommand(cmd, { isFailure }) && !interrupted ──► locked append testsRun
```

### Detailed Implementation Plan

1. **Add `'tdd-gate'` to `BUILTIN_PACKS` in `scripts/skill-packs.js`**:
   - Add `'tdd-gate'` entry with `name`, `description`, `triggers` (`['tdd', 'test-driven', 'red before green', 'failing test', 'write test first']`), 4 NEVER/ALWAYS TDD rules, and `packTemplate`.
   - Zero changes to existing functions (`registerSkillPack`, `listSkillPacks`, `getSkillPack`, `matchSkillPacks`, `installSkillPackRules`, `measureSkillTokens`).

2. **Create `scripts/tdd-gate.js`** (modeled on `scripts/three-strikes-gate.js` and `scripts/reply-discipline-gates.js`):
   - **Unified `cwd` & Repo Root Resolution (`resolveTddContext(payload, options)`)**:
     - `cwd`: `options.projectDir || options.cwd || payload.cwd || (Array.isArray(payload.workspace_roots) && payload.workspace_roots[0]) || env.CLAUDE_PROJECT_DIR || process.cwd()`.
     - Self-contained `existingRealPath(candidate)`: walks missing path segments up to the deepest existing ancestor, calls `fs.realpathSync`, and appends remaining segments (fixing macOS `/tmp` vs `/private/tmp` symlinks cleanly; falls back to `path.resolve(candidate)` if a symlink error occurs).
     - Anchor relative `filePath` to `cwd` (`path.resolve(cwd, filePath)`) before calling `existingRealPath`.
     - Resolve `repoRoot` via `existingRealPath(resolveLocalProject(cwd).gitRoot || cwd)` (`scripts/project-identity.js`) so subdirectory `cwd`s share the same repo root and ledger key.
   - **Config Precedence (`loadConfig(options = {})`)**:
     - `DEFAULTS = { windowMinutes: 120, mode: 'block' }`.
     - Reuses `reply.loadConfig({ projectDir: options.projectDir, cwd: options.cwd || cwd, env })` (`scripts/reply-discipline-gates.js`) to read `config/pr-discipline.json` (`tddGate` sub-object) and `<cwd>/.thumbgate/tdd-gate.json`.
     - Precedence for `enabled` (highest to lowest):
       1. `env.THUMBGATE_TDD_GATE`: `'0'|'false'|'off'` forces `enabled: false`; `'1'|'true'|'on'` forces `enabled: true`.
       2. `<repoRoot>/.thumbgate/tdd-gate.json` (or `<cwd>/.thumbgate/tdd-gate.json`) if `typeof localCfg.enabled === 'boolean'`.
       3. `config/pr-discipline.json` if `cfg.enabled === true && tddGate.enabled === true`.
       4. Otherwise `enabled: false` (opt-in by default).
     - `windowMinutes` and `mode` (`'block' | 'warn'`) merge from `DEFAULTS` -> `config/pr-discipline.json` `tddGate` -> `.thumbgate/tdd-gate.json`, with `env.THUMBGATE_TDD_MODE` (`'warn'|'block'`) taking precedence if set to `'warn'` or `'block'`.
   - **Session & Project Keying (`sessionLedgerId(payload, options)`)**:
     - `projectKey = resolveLocalProject(repoRoot).projectKey`.
     - Explicit `sessionKey`: `payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || (payload.session && payload.session.id) || env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CODEX_SESSION_ID || env.CURSOR_SESSION_ID || env.CURSOR_TRACE_ID || env.THUMBGATE_SESSION_ID`.
     - Read-only fallback when absent: `anon-${sha256(projectKey).slice(0, 10)}` (never mutates `anon-session.json`; expires via `windowMinutes`).
     - Ledger file: `<ledgerDir>/tdd-${sha256(`${projectKey}::${sessionKey}`).slice(0, 16)}.json` where `ledgerDir` is `env.THUMBGATE_TDD_LEDGER_DIR || env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || os.homedir(), '.thumbgate', 'pr-discipline')`.
   - **Tool & Path Classification**:
     - Canonicalize `tool_name` / `tool_input` via `canonicalizeToolCall` (`scripts/harness-tool-names.js`).
     - `extractTargetPaths(toolName, toolInput)`: for `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, extracts `file_path`, `notebook_path`, and `edits[].file_path` (deduplicated).
     - `isProtectedTddPath(filePath, cwd, ledgerDir)`: true for `.thumbgate/tdd-gate.json`, `config/pr-discipline.json`, or `<ledgerDir>/tdd-*.json`.
     - `isTestFile(filePath, repoRoot)`: case-insensitive (`/i`); requires path inside `repoRoot` (`relPath` does not start with `..` and is not absolute outside `repoRoot`), requires a code/notebook extension (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.ipynb`), excludes `fixtures/`, `__fixtures__/`, `__mocks__/`, `mocks/`, `test-utils/`, `helpers/`, and matches either top-level test roots (`^(?:tests?|__tests__|specs?|e2e)(?:\/|$)/i`) or test filename patterns (`\.(?:test|spec|e2e|integration)\.[a-z0-9]+$`, `_test\.[a-z0-9]+$`, `(?:^|\/)test_[^/]+\.[a-z0-9]+$`, `(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|swift|php)$`).
     - `isSourceFile(filePath, repoRoot)`: case-insensitive (`/i`); returns `false` if empty, `isTestFile`, inside exempt dirs (`docs/`, `.changeset/`, `.github/`, `.claude/`, `.cursor/`, `.agents/`, `config/`, `node_modules/`, `dist/`, `build/`, `coverage/`, `vendor/`, `proof/`, `evals/`, `__mocks__/`, `fixtures/`, `__fixtures__/`, `test-utils/`, `migrations/`), or matching config filenames (`*.config.{js,mjs,cjs,ts,mts,cts}`, `jest.setup.*`, `vitest.setup.*`). Returns `true` for recognized source extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.sh`, `.ipynb`).
   - **Quote-Aware Test Command Detection (`isTestCommand(command, { isFailure })`)**:
     - Strips heredoc bodies (`<<['"]?(\w+)['"]?[\s\S]*?\n\1`), tokenizes/splits on `&&`, `||`, `;`, `|`, `&`, `\n` ONLY outside single quotes (`'...'`), double quotes (`"..."`), and backslash escapes (preventing false unlocks from `git commit -m 'fix; npm test'` or `echo "a && pytest"`).
     - Unwraps `sh -c "..."` / `bash -c "..."`, strips leading `VAR=val` env assignments, `env`, `timeout <dur>`, and `cd <dir>` prefixes.
     - Recognizes `node [...flags] --test`, `npm test|t`, `npm run test*`, `npx [-y] jest|vitest|mocha|ava|playwright|tsx --test`, `pnpm [exec|run] test*`, `yarn [run] test*`, `bun test`, `deno test`, `pytest`, `uv run pytest`, `python[3] -m pytest|unittest`, `go test`, `cargo test`, `rspec`, `bundle exec rspec`, `rake test`, `mvn test`, `gradle test`, `./gradlew test`, `dotnet test`, `phpunit`, `mix test`, `swift test`, `ctest`, `make test`, `./node_modules/.bin/jest|vitest|mocha`, excluding `--help`/`--version`/`--list` probes.
     - When `isFailure === true`, requires the first non-env/non-`cd`/non-probe segment to be a test command so `eslint . && npm test` failing during `eslint` does not unlock.
   - **Locked Ledger & `failed(payload)`**:
     - `recordResult(payload, options)`: returns `null` immediately when `!cfg.enabled`. Rejects `hook_event_name === 'PostToolUseFailure'` for edit tools; checks `failed(payload)` (`PostToolUseFailure`, `payload.error`, `tool_response.is_error === true`, `tool_response.isError === true`, `tool_response.success === false`, `tool_response.ok === false`, or numeric `exit_code`/`exitCode`/`returnCode`/`code !== 0`).
     - Acquires `withFileLedgerLock(`${file}.lock`, ..., { waitForWriter: true })` (with bounded retry up to 400ms on `THUMBGATE_LEDGER_BUSY` before failing open), prunes expired records older than `windowMinutes`, writes `${file}.${pid}.tmp`, and calls `fs.renameSync` atomically.
   - **`evaluatePre(payload, options)`**:
     - Allows (`{ deny: false }`) when `!cfg.enabled` or `THUMBGATE_HOTFIX_BYPASS === '1'`.
     - Denies edits to `isProtectedTddPath(...)` with `[GATE:tdd-gate]`.
     - Allows when `sourcePaths.length === 0`.
     - Checks per-session ledger for fresh (`now - lastTestActivityAt <= windowMinutes * 60_000`) `testsWritten` or `testsRun`.
     - If missing: checks `adminOverride.isOverrideActive('tdd-gate')` (if active or `cfg.mode === 'warn'`, returns `{ deny: false, warn: true, rule: 'tdd-gate', reason }`; otherwise `{ deny: true, rule: 'tdd-gate', reason: '[GATE:tdd-gate] ...' }`).

3. **Docs, Tests, and Changeset**:
   - `docs/guides/anti-babysitting-gates.md`: add `TDD gate (Red before Green)` row and `PreToolUse` / `PostToolUse` / `PostToolUseFailure` wiring snippet alongside `scripts/three-strikes-gate.js` (keeping `<!-- docs-ref-ignore -->` on `config/pr-discipline.json` references).
   - `tests/tdd-gate.test.js`: unit + CLI (`pre`/`post` stdin/stdout) tests covering path/command classification, macOS `/tmp` realpath handling, `tests/fixtures/` exclusion, multi-path `MultiEdit`, quoted `git commit -m 'fix; npm test'`, `lint && npm test` on `PostToolUseFailure`, config precedence, per-session locked writes, cross-repo isolation, Red test fail unlocking, failed `Edit` NOT unlocking, `warn` mode, `admin-override` (`unblock`), `THUMBGATE_HOTFIX_BYPASS=1`, tamper protection, and fail-open behavior.
   - `tests/metaclaw-features.test.js`: assert `'tdd-gate'` in `BUILTIN_PACKS` and `matchSkillPacks('tdd red green')` / `installSkillPackRules('tdd-gate')`.
   - `.changeset/tg-13-tdd-gate-rule-pack.md`: patch changeset.

## Alternatives Considered

### Alternative A: Standalone discipline gate (`scripts/tdd-gate.js`, same model as `scripts/three-strikes-gate.js`) vs. modifying `scripts/gates-engine.js`, `hooks/hooks.json`, and `auto-wire-hooks.js`

*   **Pros of standalone `scripts/tdd-gate.js`**: Opt-in without adding startup cost to `observe-tool-result` on every file edit across all sessions, avoids cross-harness deadlocks on single-sided harnesses (Cursor `--shell-only`, MCP `gate_check`, Gemini, Forge), keeps npm bundle file counts at baseline, and matches `docs/guides/anti-babysitting-gates.md` (`three-strikes-gate.js`).
*   **Cons**: Requires explicit hook wiring in user/project `settings.json` (documented in `docs/guides/anti-babysitting-gates.md`), rather than running inside `thumbgate gate-check`.
*   **Decision**: Follow the proven `three-strikes-gate.js` standalone discipline-gate architecture (`TG-18`) paired with the `'tdd-gate'` entry in `BUILTIN_PACKS` (`scripts/skill-packs.js`).

### Alternative B: Per-session locked ledger files (`tdd-<hash16>.json`) vs. single shared JSON ledger

*   **Pros of per-session-and-project ledger files**: Eliminates cross-session lock contention completely while `withFileLedgerLock` protects parallel tool calls within the same session.
*   **Cons of single shared file**: Parallel calls from independent sessions compete on one 150ms lock.
*   **Decision**: Use per-session-and-project ledger files protected by `withFileLedgerLock`.

## Risks & Mitigations

*   **Risk — Tampering with `.thumbgate/tdd-gate.json` or ledger files**: An agent could `Write` `{"enabled":false}` to bypass `tdd-gate`. **Mitigation**: `evaluatePre` explicitly denies edits targeting `.thumbgate/tdd-gate.json`, `config/pr-discipline.json`, and `tdd-*.json`.
*   **Risk — Quoted commit messages or failing compound commands falsely unlocking**: `git commit -m 'fix; npm test'` or `eslint && npm test` failing on `eslint` could unlock source edits. **Mitigation**: Quote-aware shell segmentation and first-segment validation on `isFailure`.
*   **Risk — Symlink/subdirectory `cwd` split ledgers**: macOS `/tmp` vs `/private/tmp` or nested package `cwd`s could hash to different ledgers. **Mitigation**: Normalize `repoRoot` with self-contained `existingRealPath` + `resolveLocalProject(cwd).gitRoot`.
*   **Risk — False positives on test fixtures or non-code files**: **Mitigation**: Exempt `.md`, `.json`, configs, `*.config.*`, `docs/`, `.changeset/`, `config/`, and allow test files immediately while excluding `fixtures/`/`__mocks__/` from unlocking production source.
*   **Risk — Corrupt ledger or I/O error wedging edits**: **Mitigation**: Fail open (`{}`) on any unexpected ledger read, lock, or parse error.

## Non-Functional Requirements

*   **Latency**: `tdd-gate` reads one small per-session JSON file (`tdd-<hash16>.json`) synchronously (<2ms).
*   **Safety & Rollback**: Opt-in by default; `THUMBGATE_TDD_GATE=0`, `THUMBGATE_HOTFIX_BYPASS=1`, or `npx thumbgate unblock tdd-gate` disables/lifts enforcement immediately; fails open on I/O or lock errors.
*   **Packaging**: `scripts/skill-packs.js` (`BUILTIN_PACKS['tdd-gate']`) is already shipped in `package.json`; `scripts/tdd-gate.js` matches `scripts/three-strikes-gate.js` as a repo-level discipline gate without inflating the npm bundle file count.

## Files

Exact repository paths touched by this change:

*   `scripts/tdd-gate.js`
*   `scripts/skill-packs.js`
*   `docs/guides/anti-babysitting-gates.md`
*   `tests/tdd-gate.test.js`
*   `tests/metaclaw-features.test.js`
*   `.changeset/tg-13-tdd-gate-rule-pack.md`
