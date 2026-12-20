# TG-13: TDD Gate as Built-in Rule Pack

*   **Author:** Antigravity (CTO session `antigravity-tg-13`)
*   **Status:** Proposed (Narrowed design matching `scripts/three-strikes-gate.js` + `scripts/skill-packs.js`)
*   **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

Agents routinely jump straight to editing production source code without writing or running a test first, producing untested changes and guess-fix loops. ThumbGate already ships built-in rule packs in `scripts/skill-packs.js` (`BUILTIN_PACKS`) and opt-in pre-action discipline gates in `scripts/` documented in `docs/guides/anti-babysitting-gates.md` (such as `scripts/three-strikes-gate.js` and `scripts/reply-discipline-gates.js`). This design adds `tdd-gate` as a built-in rule pack in `scripts/skill-packs.js` paired with a standalone, opt-in hook gate `scripts/tdd-gate.js` (`PreToolUse` + `PostToolUse` / `PostToolUseFailure`) that blocks file-edit tool calls targeting production source files inside the repository until the current project session has recorded at least one test-file write/edit or test-command run within `windowMinutes` (default `120`, Red before Green).

## The Problem

1. ThumbGate's `BUILTIN_PACKS` (`stripe-integration`, `railway-deploy`, `database-migration`, `database-agent-safety`) provide advisory domain rules, with no built-in rule pack or enforcing hook gate for Test-Driven Development ("no production edit without a test written or run first").
2. Turning on an always-on edit block across all sessions would break non-TDD workflows and existing tests; `tdd-gate` must be opt-in (following the `anti-babysitting-gates.md` pattern), tamper-resistant for its own config/ledger files, lock-safe under concurrent tool calls, isolated per project and session, and fail-open on unexpected errors.

## Goals

*   Register `'tdd-gate'` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) so `listSkillPacks()`, `getSkillPack('tdd-gate')`, `matchSkillPacks()`, `installSkillPackRules('tdd-gate')`, and RAG evals expose the TDD rule pack immediately with zero npm bundle file-count growth. (Note explicitly in the pack metadata that `installSkillPackRules('tdd-gate')` installs advisory prevention rules into `contextfs`, while PreToolUse enforcement requires wiring `scripts/tdd-gate.js`.)
*   Implement `scripts/tdd-gate.js` (`node scripts/tdd-gate.js pre` and `node scripts/tdd-gate.js post`) as a standalone opt-in `PreToolUse` / `PostToolUse` / `PostToolUseFailure` hook gate modeled on `scripts/three-strikes-gate.js`.
*   Block `Edit`, `Write`, `MultiEdit`, `NotebookEdit` (and canonicalized aliases from `scripts/harness-tool-names.js`) targeting production source files inside `repoRoot` when `tdd-gate` is enabled and the session has no fresh test write (`testsWritten`) or test run (`testsRun`) within `windowMinutes` (default `120`).
*   Record test proofs in per-session-and-project ledger files (`<ledgerDir>/tdd-<hash16>.json`) protected by `withFileLedgerLock` (`scripts/file-ledger-lock.js`) and nonce-based atomic writes, preventing cross-session lock contention and cross-repo leakage.
*   Document `tdd-gate` and its opt-in flags/hook configuration in `docs/guides/anti-babysitting-gates.md`, and support `mode: "warn"`, `THUMBGATE_HOTFIX_BYPASS=1`, `npx thumbgate unblock tdd-gate` (`admin-overrides.json`), and dashboard rule disable (`override-disabled-rules.json`) honoring `options.env`.

## Non-Goals

*   Modifying `scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `hooks/hooks.json`, `scripts/auto-wire-hooks.js`, `scripts/contextfs.js`, `scripts/admin-override.js`, `bin/cli.js`, or `package.json` — kept out of scope so existing default hook pipelines, single-sided harnesses (Cursor/MCP/Gemini/Forge), and npm bundle-size ratchets remain untouched.
*   Parsing `Bash` commands for inline shell file writes (`cat > src/app.js`) — avoided to prevent false blocks on shell diagnostics and test runners.
*   Enforcing `tdd-gate` on out-of-repo scratch files (outside `repoRoot`), or AST/coverage attribution verifying that a test asserts on the exact edited function.

## Critical User Journeys (CUJs)

### CUJ 1: Source edit blocked before test, allowed after Red test write or run

*   **Given**: `tdd-gate` is enabled (`THUMBGATE_TDD_GATE=1`, `<repoRoot>/.thumbgate/tdd-gate.json` `{"enabled": true}`, or `<repoRoot>/config/pr-discipline.json` `{"enabled": true, "tddGate": {"enabled": true}}`) and wired via `scripts/tdd-gate.js pre|post`, with no prior test activity in the session.
*   **When**: The agent invokes `Edit` / `Write` / `MultiEdit` / `NotebookEdit` (or a canonical alias like `write_file` / `edit_file`) on `scripts/feature.js`.
*   **Then**: `scripts/tdd-gate.js pre` denies the call with `[GATE:tdd-gate] ...` instructing the agent to write a failing test or run a test command first. After the agent writes non-empty `tests/feature.test.js` (`post` on `PostToolUse` records `testsWritten`) or runs `node --test tests/feature.test.js` (including a failing Red run via `PostToolUseFailure` or non-zero `PostToolUse` exit code, excluding `126`/`127` and interrupted runs, recording `testsRun`), a subsequent edit to `scripts/feature.js` is allowed.

### CUJ 2: Docs, configs, test helpers, and test files remain unblocked (while fixtures do not unlock source edits)

*   **Given**: `tdd-gate` is enabled with no prior test activity.
*   **When**: The agent edits `README.md`, `vitest.config.ts`, `config/gates/default.json`, `.changeset/foo.md`, `tests/helpers/setup.js`, `src/helpers/format.test.js`, or `tests/feature.test.js`.
*   **Then**: `pre` allows all of them immediately. Real test files inside `repoRoot` (`tests/feature.test.js`, `src/helpers/format.test.js`) record `testsWritten` on successful `PostToolUse`, whereas `tests/fixtures/data.js`, `tests/__mocks__/db.js`, empty `Write` payloads, and files outside `repoRoot` do NOT record `testsWritten` and do NOT unlock `scripts/feature.js`.

### CUJ 3: Escape hatches, tamper resistance, and fail-open behavior

*   **Given**: `tdd-gate` is enabled and blocking a production source edit.
*   **When**: The operator runs `npx thumbgate unblock tdd-gate --reason "hotfix"`, disables `tdd-gate` in the dashboard (`override-disabled-rules.json`), sets `THUMBGATE_HOTFIX_BYPASS=1`, sets `THUMBGATE_TDD_GATE=0`, or configures `mode: "warn"`; conversely, if an agent tries to edit `<repoRoot>/.thumbgate/tdd-gate.json`, `<repoRoot>/config/pr-discipline.json`, or `<ledgerDir>/tdd-<hash16>.json`.
*   **Then**: Overrides/hotfix/warn allow the edit (emitting `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }` with **no** `permissionDecision` field so other `PreToolUse` denials are never clobbered); agent edits to `tdd-gate` config or ledger files are denied with `[GATE:tdd-gate]`; and any unexpected I/O or JSON parse error fails open (`{}`).

## Plan (Technical Architecture)

```text
  PreToolUse (Edit | Write | MultiEdit | NotebookEdit)
       │
       ▼
  scripts/tdd-gate.js pre
       │
       ├── !config.enabled OR THUMBGATE_HOTFIX_BYPASS=1 ──► allow ({})
       ├── targets <repoRoot>/.thumbgate/tdd-gate.json, <repoRoot>/config/pr-discipline.json, or <ledgerDir>/tdd-*.json ──► deny ([GATE:tdd-gate] tamper guard)
       ├── targetPaths contains 0 in-repo production source files (test/exempt/out-of-repo/empty) ──► allow ({})
       ├── per-session ledger <ledgerDir>/tdd-<hash16>.json has fresh testsWritten or testsRun ──► allow ({})
       └── otherwise ──►
               mode=='warn' or env-aware admin-override / dashboard-disable active ──► { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }
               otherwise ──► { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '[GATE:tdd-gate] ...' } }

  PostToolUse (Edit | Write | MultiEdit | NotebookEdit | Bash) / PostToolUseFailure (Bash)
       │
       ▼
  scripts/tdd-gate.js post
       │
       ├── !config.enabled ──► return {} (zero ledger I/O)
       ├── !isInterrupted(payload) && hook_event_name !== 'PostToolUseFailure' && !failed(payload) && Edit-like && nonEmptyWrite && isTestFile(path, repoRoot) ──► locked append testsWritten
       └── !isInterrupted(payload) && Bash && isTestCommand(cmd, { isFailure, exitCode }) ──► locked append testsRun
```

### Detailed Implementation Plan

1. **Add `'tdd-gate'` to `BUILTIN_PACKS` in `scripts/skill-packs.js`**:
   - Add `'tdd-gate'` entry with:
     - `name`: `'tdd-gate'`
     - `description`: `'TDD gate: require a test write or test run before editing production source files (Red before Green). Advisory rules via contextfs; pair with scripts/tdd-gate.js hooks for PreToolUse enforcement.'`
     - `triggers`: `['tdd', 'test-driven', 'red before green', 'failing test', 'write test first']`
     - `rules`: 4 NEVER/ALWAYS TDD rules (`Red before Green`, `write a failing test or run the relevant test suite first`, `re-run tests after editing production source`, `never bypass by deleting/skipping failing tests`).
     - `packTemplate`: `{ namespaces: ['memoryError', 'memoryLearning', 'rules'], maxItems: 8, maxChars: 6000, queryPrefix: 'tdd test driven red green failing test before source edit' }`.

2. **Create `scripts/tdd-gate.js`** (modeled on `scripts/three-strikes-gate.js`):
   - **Payload Normalization**:
     - Normalize `toolName = payload.tool_name || payload.toolName || ''` and `toolInput = payload.tool_input || payload.toolInput || {}`, then run `canonicalizeToolCall(toolName, toolInput)` (`scripts/harness-tool-names.js`).
   - **Unified `cwd` & `repoRoot` Resolution (`resolveTddContext(payload, options)`)**:
     - `rawCwd = options.projectDir || options.cwd || payload.cwd || (Array.isArray(payload.workspace_roots) && payload.workspace_roots[0]) || env.CLAUDE_PROJECT_DIR || process.cwd()`.
     - Self-contained `existingRealPath(candidate)`: walks missing path segments up to the deepest existing ancestor, calls `fs.realpathSync`, and appends remaining segments (fixing macOS `/tmp` vs `/private/tmp` and `/var` vs `/private/var` symlinks; falls back safely to `path.resolve(candidate)` on symlink/ENOENT errors).
     - `cwd = existingRealPath(rawCwd)`.
     - Resolve git top-level via `resolveGitToplevelFast(cwd)` (`scripts/project-identity.js`), falling back when `null` (worktrees/custom git config) to `execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim()` if valid, else `cwd`; set `repoRoot = existingRealPath(toplevel || cwd)`.
     - Anchor relative `filePath` to `cwd` (`path.resolve(cwd, filePath)`) before calling `existingRealPath`.
   - **Config Precedence & Validation (`loadConfig(payload, options)`)**:
     - `DEFAULTS = { windowMinutes: 120, mode: 'block' }`.
     - Explicit candidate roots for `config/pr-discipline.json`: deduplicated `[options.projectDir, repoRoot, cwd]` (never falling back to `process.cwd()` when `payload.cwd` or `options.cwd` is known). Read `.thumbgate/tdd-gate.json` at `[options.projectDir, repoRoot, cwd]`.
     - Precedence for `enabled` (highest to lowest):
       1. `env.THUMBGATE_TDD_GATE`: `'0'|'false'|'off'` forces `enabled: false`; `'1'|'true'|'on'` forces `enabled: true`.
       2. `<root>/.thumbgate/tdd-gate.json` if `typeof localCfg.enabled === 'boolean'`.
       3. `<root>/config/pr-discipline.json` if `cfg.enabled === true && tddGate.enabled === true`.
       4. Otherwise `enabled: false`.
     - Validate `windowMinutes`: accept `Number.isFinite(Number(v)) && Number(v) > 0` (else default `120`). Validate `mode`: accept `'warn'` or `'block'` (else default `'block'`), with `env.THUMBGATE_TDD_MODE` overriding if `'warn'` or `'block'`.
   - **Session & Project Keying (`sessionLedgerId(payload, options)`)**:
     - `projectKey = resolveLocalProject(repoRoot).projectKey` (`scripts/project-identity.js`).
     - Explicit `sessionKey`: `payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || (payload.session && payload.session.id) || env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CODEX_SESSION_ID || env.CURSOR_SESSION_ID || env.CURSOR_TRACE_ID || env.THUMBGATE_SESSION_ID`.
     - Read-only fallback when absent: `anon-${sha256(projectKey).slice(0, 10)}` (never mutates `anon-session.json`; expires via `windowMinutes`).
     - Ledger file: `path.join(realLedgerDir, 'tdd-' + sha256(`${projectKey}::${sessionKey}`).slice(0, 16) + '.json')`, where `realLedgerDir = existingRealPath(env.THUMBGATE_TDD_LEDGER_DIR || env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || os.homedir(), '.thumbgate', 'pr-discipline'))`.
   - **Target Extraction & Tamper Guard**:
     - `extractTargetPaths(toolName, toolInput)`: for `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, extracts `file_path`, `notebook_path`, and `edits[].file_path || edits[].path` (deduplicated).
     - `isProtectedTddPath(filePath, { cwd, repoRoot, realLedgerDir })`: resolves `realTarget = existingRealPath(path.resolve(cwd, filePath))`; returns `true` if `realTarget` equals `<repoRoot>/.thumbgate/tdd-gate.json`, `<cwd>/.thumbgate/tdd-gate.json`, `<repoRoot>/config/pr-discipline.json`, `<cwd>/config/pr-discipline.json`, or sits directly inside `realLedgerDir` matching `/^tdd-[0-9a-f]+\.json(?:\.lock)?$/i`.
   - **Path Classification (`isTestFile`, `isSourceFile`)**:
     - Compute `relPath` relative to `repoRoot` (POSIX `/`); `inRepo = relPath !== '' && !relPath.startsWith('..') && !path.isAbsolute(relPath)`. If `!inRepo`, both `isTestFile` and `isSourceFile` return `false`.
     - `isTestFile(filePath, repoRoot)`: requires `inRepo` and a recognized code/notebook extension (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.ipynb`, case-insensitive). Explicitly test-named files (`/\.(?:test|spec|e2e|integration)\.[a-z0-9]+$/i`, `/_test\.[a-z0-9]+$/i`, `/(?:^|\/)test_[^/]+\.[a-z0-9]+$/i`, or **case-sensitive** `/(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|swift|php)$/` — preventing `contest.php`/`latest.java` false positives) always return `true` even inside `src/helpers/format.test.js`. Otherwise, return `true` only if inside a test root (`/(?:^|\/)(?:tests?|__tests__|specs?|e2e)(?:\/|$)/i`) AND NOT inside `/(?:^|\/)(?:fixtures?|__fixtures__|__mocks__|mocks?|test-utils?|helpers?)(?:\/|$)/i`.
     - `isSourceFile(filePath, repoRoot)`: returns `false` if `!inRepo`, `isTestFile`, inside exempt directories (`/(?:^|\/)(?:tests?|__tests__|specs?|e2e|docs|\.changeset|\.github|\.claude|\.cursor|\.agents|config|node_modules|dist|build|coverage|vendor|proof|evals|__mocks__|fixtures?|__fixtures__|test-utils?|mocks?|migrations)(?:\/|$)/i`), or matching runner/build/lint config filenames (`/(?:^|\/)[^/]+\.config\.(?:js|mjs|cjs|ts|mts|cts)$/i`, `/(?:^|\/)(?:jest|vitest)\.setup\.[a-z0-9]+$/i`). Returns `true` for recognized source extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.sh`, `.ipynb`, case-insensitive).
   - **Quote-Aware Test Command Detection (`isTestCommand(command, { isFailure, exitCode })`)**:
     - If `isFailure && (exitCode === 126 || exitCode === 127)` ("not executable" / "command not found"), return `false`.
     - Strip heredocs (`<<-?['"]?(\w+)['"]?` matched up to a full-line `\n\1\b` outside quotes) and scan character-by-character respecting `'...'`, `"..."`, and `\` escapes to split segments on `&&`, `||`, `;`, `|`, `&`, `\n` ONLY outside quotes, preserving the operator before each segment.
     - On `isFailure === false`, ignore segments preceded by `||` (since on exit 0 the preceding command succeeded and the `|| <test>` branch did not execute).
     - On `isFailure === true`, evaluate only the first non-env/non-`cd`/non-probe segment (so `eslint . && npm test` failing on `eslint` does not unlock).
     - Unwrap `(?:\/[\w./-]+\/)?(?:sh|bash|zsh)\s+-(?:[a-z]*c)\s+(['"]...)`, strip leading `VAR=val` assignments, `env`, `timeout (?:-s\s+\S+\s+)?\S+`, `cd <dir>`, and allow runner flags before `test` (`npm (?:--prefix\s+\S+\s+)?(?:test|t|run\s+test\S*)`, `pnpm (?:--filter\s+\S+\s+)?(?:exec\s+|run\s+)?test\S*`, `yarn (?:workspace\s+\S+\s+)?(?:run\s+)?test\S*`, `npx (?:-y\s+)?(?:jest|vitest|mocha|ava|playwright|tsx\s+--test)`, `node (?:\S+\s+)*--test`, `bun test`, `deno test`, `pytest`, `uv run pytest`, `python[3]? -m (?:pytest|unittest)`, `go test`, `cargo test`, `bundle exec rspec`, `rspec`, `rake test`, `mvn test`, `gradle test`, `./gradlew test`, `dotnet test`, `phpunit`, `mix test`, `swift test`, `ctest`, `make test`, `./node_modules/.bin/(?:jest|vitest|mocha)`), excluding `--help`/`--version`/`--list` probes.
   - **Env-Aware Override Check (`isTddOverrideActive(options)`)**:
     - Checks `adminOverride.dashboard.isRuleDisabled('tdd-gate', env)` AND reads `path.join(env.THUMBGATE_FEEDBACK_DIR || path.join(env.HOME || os.homedir(), '.thumbgate'), 'admin-overrides.json')` directly so `options.env` (`HOME`, `THUMBGATE_FEEDBACK_DIR`) works deterministically in tests and production.
   - **Locked Ledger, Empty-Write Guard, and Interrupt-First `failed(payload)`**:
     - `isInterrupted(payload)`: returns `true` when `payload.is_interrupt === true || payload.tool_response?.interrupted === true`. Checked **before** `PostToolUseFailure` so user-aborted test runs never record `testsRun`.
     - `failed(payload)`: checks `hook_event_name === 'PostToolUseFailure'`, non-empty `payload.error`, `tool_response.is_error === true`, `tool_response.isError === true`, `tool_response.success === false`, `tool_response.ok === false`, or numeric `exit_code`/`exitCode`/`returnCode`/`code !== 0`.
     - `recordResult(payload, options)`: returns `null` immediately if `!cfg.enabled` or `isInterrupted(payload)`. For edit tools: rejects `PostToolUseFailure` and `failed(payload)`, rejects `Write` when `String(toolInput.content ?? '').trim().length === 0`, and records `testsWritten` when any extracted path passes `isTestFile(p, repoRoot)`. For `Bash`: records `testsRun` when `isTestCommand(cmd, { isFailure, exitCode })` is true.
     - Ledger writes use `withFileLedgerLock(`${file}.lock`, ..., { waitForWriter: true })` (retrying up to 400ms on `THUMBGATE_LEDGER_BUSY` before failing open), writing `${file}.${crypto.randomUUID()}.tmp` with `{ flag: 'wx', mode: 0o600 }`, `fs.renameSync` atomically, and `finally` unlink cleanup on error.
   - **CLI Output (`main(mode, options)`)**:
     - `deny` -> `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.reason } }`
     - `warn` (from `mode: 'warn'` or active override) -> `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: r.reason } }` (no `permissionDecision` field).
     - `allow` / `post` -> `{}`.

3. **Docs, Tests, and Changeset**:
   - `docs/guides/anti-babysitting-gates.md`: add `TDD gate (Red before Green)` row, hook wiring snippet alongside `scripts/three-strikes-gate.js`, and clarify in "Turn it on" that `tdd-gate` uses `THUMBGATE_TDD_GATE=1`, `.thumbgate/tdd-gate.json`, or `tddGate.enabled: true` in `config/pr-discipline.json` (with `<!-- docs-ref-ignore -->` on non-repo config paths).
   - `tests/tdd-gate.test.js`: thorough unit + CLI (`pre`/`post` stdin/stdout) tests covering all classification rules (`contest.php`, `tests/helpers/setup.js`, `src/helpers/format.test.js`, `tests/fixtures/data.js`, out-of-repo `/tmp/repro.py`), `resolveGitToplevelFast` subdirectory `cwd`, macOS `/tmp` realpath, quote-aware `isTestCommand` (`true || npm test`, `git commit -m 'fix; npm test'`, `126`/`127`, `eslint && npm test`), `isInterrupted` before `PostToolUseFailure`, empty `Write`, camelCase payloads, `options.env` admin-override & dashboard disable, `THUMBGATE_HOTFIX_BYPASS=1`, tamper guard on `<repoRoot>/.thumbgate/tdd-gate.json` and `<ledgerDir>/tdd-*.json`, invalid `windowMinutes` fallback, locked writes, and fail-open behavior.
   - `tests/metaclaw-features.test.js`: assert `'tdd-gate'` in `BUILTIN_PACKS`, `matchSkillPacks('tdd red green')`, and `installSkillPackRules('tdd-gate')`.
   - `.changeset/tg-13-tdd-gate-rule-pack.md`: patch changeset.

## Alternatives Considered

### Alternative A: Standalone discipline gate (`scripts/tdd-gate.js`) vs. modifying `scripts/gates-engine.js`, `hooks/hooks.json`, and `auto-wire-hooks.js`

*   **Pros of standalone `scripts/tdd-gate.js`**: Opt-in without adding startup cost to `observe-tool-result` across all sessions, avoids cross-harness deadlocks on single-sided harnesses (Cursor `--shell-only`, MCP `gate_check`, Gemini, Forge), keeps npm bundle file counts at baseline, and matches `docs/guides/anti-babysitting-gates.md` (`three-strikes-gate.js`).
*   **Cons**: Requires explicit hook wiring in user/project `settings.json` (documented in `docs/guides/anti-babysitting-gates.md`), rather than running inside `thumbgate gate-check`.
*   **Decision**: Follow the `three-strikes-gate.js` standalone discipline-gate architecture (`TG-18`) paired with `'tdd-gate'` in `BUILTIN_PACKS` (`scripts/skill-packs.js`).

### Alternative B: Per-session locked ledger files (`tdd-<hash16>.json`) vs. single shared JSON ledger

*   **Pros of per-session-and-project ledger files**: Eliminates cross-session lock contention completely while `withFileLedgerLock` protects parallel tool calls within the same session.
*   **Cons of single shared file**: Parallel calls from independent sessions compete on one 150ms lock.
*   **Decision**: Use per-session-and-project ledger files protected by `withFileLedgerLock`.

## Risks & Mitigations

*   **Risk — Tampering with `.thumbgate/tdd-gate.json` or ledger files**: An agent could `Write` `{"enabled":false}` to bypass `tdd-gate`. **Mitigation**: `evaluatePre` explicitly denies edits targeting `<repoRoot>/.thumbgate/tdd-gate.json`, `<repoRoot>/config/pr-discipline.json`, and `<ledgerDir>/tdd-*.json`.
*   **Risk — Quoted/OR commands or aborted runs falsely unlocking**: `true || npm test`, `git commit -m 'fix; npm test'`, `eslint && npm test` failing on `eslint`, exit `127`, or user-interrupted runs could unlock source edits. **Mitigation**: Quote-aware segmentation, `||`-success filtering, first-segment check on failure, `126`/`127` exclusion, and `isInterrupted` check before `PostToolUseFailure`.
*   **Risk — Anonymous cross-run sharing when `session_id` is omitted**: Harnesses that omit `session_id` fall back to `anon-${sha256(projectKey).slice(0, 10)}` for up to `windowMinutes` (120m). **Mitigation**: Explicit trade-off documented here; any harness supplying `session_id` / `conversation_id` is strictly isolated per session.
*   **Risk — Packaging disconnect between `BUILTIN_PACKS` and standalone hook script**: `scripts/skill-packs.js` ships in npm (`installSkillPackRules` registers advisory rules), while `scripts/tdd-gate.js` is a repo discipline gate like `scripts/three-strikes-gate.js`. **Mitigation**: Stated explicitly in `BUILTIN_PACKS['tdd-gate'].description` and `docs/guides/anti-babysitting-gates.md`.
*   **Risk — Corrupt ledger or I/O error wedging edits**: **Mitigation**: Fail open (`{}`) on any unexpected ledger read, lock, or parse error.

## Non-Functional Requirements

*   **Latency**: `tdd-gate` reads one small per-session JSON file (`tdd-<hash16>.json`) synchronously (<2ms).
*   **Safety & Rollback**: Opt-in by default; `THUMBGATE_TDD_GATE=0`, `THUMBGATE_HOTFIX_BYPASS=1`, or `npx thumbgate unblock tdd-gate` disables/lifts enforcement immediately; fails open on I/O or lock errors.
*   **Packaging**: `scripts/skill-packs.js` (`BUILTIN_PACKS['tdd-gate']`) ships in `package.json`; `scripts/tdd-gate.js` matches `scripts/three-strikes-gate.js` as a repo-level discipline gate without inflating the npm bundle file count.

## Files

Exact repository paths touched by this change:

*   `scripts/tdd-gate.js`
*   `scripts/skill-packs.js`
*   `docs/guides/anti-babysitting-gates.md`
*   `tests/tdd-gate.test.js`
*   `tests/metaclaw-features.test.js`
*   `.changeset/tg-13-tdd-gate-rule-pack.md`
