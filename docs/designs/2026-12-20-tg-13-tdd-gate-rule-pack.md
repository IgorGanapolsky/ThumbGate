# TG-13: TDD Gate as Built-in Rule Pack

*   **Author:** Antigravity (CTO session `antigravity-tg-13`)
*   **Status:** Proposed (Narrowed design matching `scripts/three-strikes-gate.js` + `scripts/skill-packs.js`)
*   **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

Agents routinely jump straight to editing production source code without writing or running a test first, producing untested changes and guess-fix loops. ThumbGate already ships built-in rule packs in `scripts/skill-packs.js` (`BUILTIN_PACKS`) and opt-in pre-action discipline gates in `scripts/` documented in `docs/guides/anti-babysitting-gates.md` (such as `scripts/three-strikes-gate.js` and `scripts/reply-discipline-gates.js`). This design adds `tdd-gate` as a built-in rule pack in `scripts/skill-packs.js` paired with a standalone, opt-in hook gate `scripts/tdd-gate.js` (`PreToolUse` + `PostToolUse` / `PostToolUseFailure`) that blocks file-edit tool calls targeting production source files inside a git repository until the current project session has recorded at least one test-file write/edit or test-command run within `windowMinutes` (default `120`, Red before Green per task window).

## The Problem

1. ThumbGate's `BUILTIN_PACKS` (`stripe-integration`, `railway-deploy`, `database-migration`, `database-agent-safety`) provide advisory domain rules, with no built-in rule pack or enforcing hook gate for Test-Driven Development ("no production edit without a test written or run first").
2. Turning on an always-on edit block across all sessions would break non-TDD workflows and existing tests; `tdd-gate` must be opt-in (following the `anti-babysitting-gates.md` pattern), tamper-resistant for its own config/ledger/override/cache files (including case-insensitive macOS/Windows paths and dangling symlinks), lock-safe under concurrent tool calls, isolated per project and session, and fail-open on unexpected errors.

## Goals

*   Register `'tdd-gate'` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) with exact non-colliding trigger `['tdd']` (length 3, avoiding `matchSkillPacks` 4-char substring collisions) so `listSkillPacks()`, `getSkillPack('tdd-gate')`, `matchSkillPacks()`, `installSkillPackRules('tdd-gate')`, and RAG evals expose the TDD rule pack with zero false-positive keyword pollution and zero npm bundle file-count growth.
*   Implement `scripts/tdd-gate.js` (`node scripts/tdd-gate.js pre` and `node scripts/tdd-gate.js post`) as a standalone opt-in `PreToolUse` / `PostToolUse` / `PostToolUseFailure` hook gate modeled on `scripts/three-strikes-gate.js`.
*   Resolve the git repository root independently for every edited target path (resolving dangling symlinks and walking up from non-existent subdirectories to the deepest existing ancestor) and for every matched `Bash` test segment with frozen `effectiveCwd` and unified runner/flag parsing.
*   Record test proofs in bounded per-session-and-project ledger files (`<ledgerDir>/tdd-<hash16>.json`) using `withJsonStore(file, (write) => ...)` (`scripts/file-ledger-lock.js`), with lock-safe rotated GC running once per `PostToolUse` invocation after releasing active locks.
*   Document `tdd-gate` and its separate opt-in flags/hook configuration in `docs/guides/anti-babysitting-gates.md`, and support `mode: "warn"`, `THUMBGATE_HOTFIX_BYPASS=1`, `npx thumbgate unblock tdd-gate` (`admin-overrides.json`), and dashboard overrides (`adminOverride.dashboard.applyPersonOverrides`).

## Non-Goals

*   Modifying `scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `hooks/hooks.json`, `scripts/auto-wire-hooks.js`, `scripts/contextfs.js`, `scripts/admin-override.js`, `bin/cli.js`, or `package.json` — kept out of scope so existing default hook pipelines, single-sided harnesses (Cursor/MCP/Gemini/Forge), and npm bundle-size ratchets remain untouched.
*   Parsing `Bash` commands for inline shell file writes (`cat > src/app.js`, `rm tdd-*.json`) or protecting `.claude/settings*.json` — documented as known standalone-hook boundaries.
*   Enforcing `tdd-gate` on out-of-repo scratch files (outside any git repo), or AST/coverage attribution verifying that a test asserts on the exact edited function.

## Critical User Journeys (CUJs)

### CUJ 1: Source edit blocked before test, allowed after Red test write or run

*   **Given**: `tdd-gate` is enabled (`THUMBGATE_TDD_GATE=1`, `<root>/.thumbgate/tdd-gate.json` `{"enabled": true}`, or `(cfg.enabled === true || THUMBGATE_PR_DISCIPLINE=1) && tddGate.enabled === true` in `<root>/config/pr-discipline.json`) and wired via `scripts/tdd-gate.js pre|post`, with no prior test activity in the session for that repo.
*   **When**: The agent invokes `Edit` / `Write` / `MultiEdit` / `NotebookEdit` (or a canonical alias like `write_file` / `edit_file`) on `scripts/feature.js` or a new directory `src/new-mod/auth.ts` (including cell deletions or empty edits on production `.ipynb`/source files).
*   **Then**: `scripts/tdd-gate.js pre` denies the call with `[GATE:tdd-gate] ...` (and passes the canonicalized deny JSON string through `applyPersonOverrides`, writing `override-recent-blocks.json`). After the agent writes a non-empty test (including `tests/new-mod/auth.test.ts`, `tests/setup-wizard.test.js`, `src/setup.test.ts`, `tests/model.test.ipynb` via `NotebookEdit`, `models/user_spec.rb`, `src/mocks/db.test.js`, `src/foo.test.sh`) or runs `node --test`, `npm run build && npm test`, `npx jest --grep "/api/users"`, or `cd repo-B && npm test` (including a failing Red run via `PostToolUseFailure` or non-zero `PostToolUse` exit code, even if stderr says `"connection interrupted"`, excluding `126`/`127`, `bash -nc`, `if false; then`, background `&`, and harness interrupts), a subsequent edit to `scripts/feature.js` (and multi-file implementations within `windowMinutes`) is allowed.

### CUJ 2: Docs, root configs, monorepo test helpers, and test files remain unblocked (while fixtures/out-of-repo runs do not unlock source edits)

*   **Given**: `tdd-gate` is enabled with no prior test activity.
*   **When**: The agent edits `README.md`, `vitest.config.ts`, `.eslintrc.js`, `.lintstagedrc.json`, `src/types.d.ts`, `src/Button.stories.tsx`, `src/perf.bench.ts`, `config/gates/default.json`, `.changeset/foo.md`, `tests/helpers/setup.js`, `packages/api/tests/unit/setup/init.ts`, `packages/api/tests/unit/helpers/db.ts`, `tests/__init__.py`, `tests/conftest.py`, `src/helpers/format.test.js`, or `tests/feature.test.js`.
*   **Then**: `pre` allows all of them immediately. Production modules like `src/config/auth.ts`, `src/build/compiler.ts`, `src/support/billing.ts`, `src/spec/constants.ts`, and `src/spec/helpers/parser.ts` ARE gated as production source. Real test files (`tests/feature.test.js`, `packages/api/e2e/login.ts`, `src/mocks/db.test.js`, `src/setup.test.ts`, `src/helpers/format.test.js`) record `testsWritten` on successful `PostToolUse`, whereas `tests/fixtures/fake.test.js`, `tests/conftest.py`, `tests/__init__.py`, `packages/api/tests/unit/setup/init.ts`, `packages/api/tests/unit/helpers/db.ts`, empty/no-op/delete edits, files outside any git repo, and out-of-repo `Bash` test runs (`cd /tmp && pytest`, `npx vitest run /tmp/trivial.test.ts`, `cd /tmp && pytest; cd /repo-A && true`, `sh -c "cd /tmp && pytest"`, `cd repo-A && pytest /tmp/trivial.py`, `pytest` from `cwd = /tmp` even when `CLAUDE_PROJECT_DIR` points to `repo-A`) do NOT unlock repo source edits.

### CUJ 3: Escape hatches, non-overridable tamper guard, and fail-open behavior

*   **Given**: `tdd-gate` is enabled (or `THUMBGATE_TDD_GATE` is not explicitly `'0'|'false'|'off'`).
*   **When**: The operator runs `npx thumbgate unblock tdd-gate --reason "hotfix"`, clicks "Allow once" / "Disable for 1 hour" in `thumbgate dashboard` (`applyPersonOverrides`), sets `THUMBGATE_HOTFIX_BYPASS=1`, sets `THUMBGATE_TDD_GATE=0`, or configures `mode: "warn"`; conversely, if an agent tries to edit (directly or via a dangling symlink) global `<ledgerDir>/tdd-*.json(.lock/*)` / `admin-overrides.json(.lock/*)` / `override-*.json` / `cache/project-identity.json` / `machine-id`, or (when enabled in that repo) `<repo>/.thumbgate/tdd-gate.json` (or `TDD-GATE.json` on macOS) / `<repo>/config/pr-discipline.json` (even in a mixed `MultiEdit` or with `THUMBGATE_HOTFIX_BYPASS=1`).
*   **Then**: `THUMBGATE_HOTFIX_BYPASS=1` and `THUMBGATE_TDD_GATE=0` emit `{}` for source edits; `mode: "warn"` and active `admin-overrides.json` grants emit `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }` with **no** `permissionDecision` field; `applyPersonOverrides` emits dashboard allow/warn/deny strings verbatim (with `MultiEdit` scoped by `files: r.violatingPaths`); any tamper hit across any entry forces `selfProtect: true`, denying unconditionally with `[GATE:self-protect-tdd-gate]` (ignoring `THUMBGATE_HOTFIX_BYPASS=1`, `warn` mode, and `applyPersonOverrides`); repos where `tdd-gate` is disabled remain free to edit `config/pr-discipline.json`; and unexpected ledger I/O errors fail open (`{}`).

## Plan (Technical Architecture)

```text
  PreToolUse (Edit | Write | MultiEdit | NotebookEdit)
       │
       ▼
  scripts/tdd-gate.js pre
       │
       ├── THUMBGATE_TDD_GATE=0|false|off ──► allow ({})
       ├── for each lossless target entry independently (symlinks resolved recursively):
       │     ├── isGlobalRuntimeProtectedPath (ledger/lock/override/session/identity-cache/machine-id) ──► immediate tamper deny ([GATE:self-protect-tdd-gate])
       │     ├── config = loadConfig(targetRepoRoot) -> !config.enabled ──► entry passes
       │     ├── isRepoConfigProtectedPath(path, targetRepoRoot) ──► immediate tamper deny ([GATE:self-protect-tdd-gate])
       │     ├── THUMBGATE_HOTFIX_BYPASS=1 ──► entry passes
       │     ├── !isSourceFile(path, targetRepoRoot) ──► entry passes
       │     ├── ledger tdd-<hash16>.json has (now - lastTestActivityAt <= config.windowMinutes * 60_000) ──► entry passes
       │     └── otherwise ──► collect violation (respecting config.mode=='warn' or admin-overrides.json)
       ├── if any entry hit tamper guard -> deny ([GATE:self-protect-tdd-gate], short-circuits warn/override/applyPersonOverrides)
       └── on non-tamper deny violation: applyPersonOverrides(denyJsonString, canonicalOverridePayload, env) -> write string verbatim

  PostToolUse (Edit | Write | MultiEdit | NotebookEdit | Bash) / PostToolUseFailure (Bash)
       │
       ▼
  scripts/tdd-gate.js post
       │
       ├── isInterrupted(payload) ──► return {} (zero ledger I/O)
       ├── hookEventName !== 'PostToolUseFailure' && !failed(payload) && Edit-like:
       │     └── for each target entry where nonNoop && config.enabled && isTestFile(path, targetRepoRoot) ──► withJsonStore append testsWritten; then rotated GC once
       └── Bash && parseTestCommand(cmd, { isFailure, exitCode, cwd, env }).matched:
             └── for each match { effectiveCwd, unwrappedSegment } -> resolveBashRepoRoot -> if targetRepoRoot && config.enabled ──► withJsonStore append testsRun; then rotated GC once
```

### Detailed Implementation Plan

1. **Add `'tdd-gate'` to `BUILTIN_PACKS` in `scripts/skill-packs.js`**:
   - Add `'tdd-gate'` entry with:
     - `name`: `'tdd-gate'`
     - `description`: `'TDD gate: require a test write or test run before editing production source files (Red before Green). Installs advisory rules via contextfs; pair with scripts/tdd-gate.js in a ThumbGate checkout for PreToolUse enforcement.'`
     - `triggers`: `['tdd']` (exact 3-char token, avoiding `matchSkillPacks` bidirectional `>= 4`-char substring matches on `'gate'`, `'green'`, `'before'`, `'test'`, `'driven'`).
     - `rules`: 4 NEVER/ALWAYS TDD rules:
       1. `'NEVER edit or write production source files before writing or running a test in the current task (Red before Green).'`
       2. `'ALWAYS write a failing test or run the relevant test suite first so test evidence exists in the session ledger.'`
       3. `'ALWAYS re-run tests after editing production source files to verify Green before claiming completion (the hook enforces initial Red-before-Green task evidence within the configured window).'`
       4. `'NEVER bypass TDD enforcement by deleting or skipping failing tests; fix the implementation or update the test honestly.'`
     - `packTemplate`: `{ namespaces: ['memoryError', 'memoryLearning', 'rules'], maxItems: 8, maxChars: 6000, queryPrefix: 'tdd red-green failing test before source edit' }`.

2. **Create `scripts/tdd-gate.js`** (modeled on `scripts/three-strikes-gate.js`):
   - **Payload Normalization**:
     - Normalize `toolName = payload.tool_name || payload.toolName || ''`, `toolInput = payload.tool_input || payload.toolInput || {}`, `hookEventName = payload.hook_event_name || payload.hookEventName || ''`, `toolResponse = payload.tool_response || payload.toolResponse || null`, and run `canonicalizeToolCall(toolName, toolInput)` (`scripts/harness-tool-names.js`).
   - **Dangling-Symlink-Safe `existingRealPath` & Per-Target `repoRoot` Resolution**:
     - `rawCwd = options.projectDir || options.cwd || payload.cwd || (Array.isArray(payload.workspace_roots) && payload.workspace_roots[0]) || env.CLAUDE_PROJECT_DIR || process.cwd()`.
     - Self-contained `existingRealPath(candidate, seen = new Set())`: always starts with `const resolved = path.resolve(candidate)` (normalizing `..` segments), walks up missing segments (`!fs.existsSync(cur)`) while checking `fs.lstatSync(cur)` at each step: if `lstatSync(cur).isSymbolicLink()` (dangling symlink whose target does not exist), reads `fs.readlinkSync(cur)`, resolves it against `path.dirname(cur)`, and recurses via `existingRealPath` (cycle-guarded via `seen`, capped at depth 16); once an existing non-dangling target is reached, calls `fs.realpathSync` and appends remaining missing segments. Thus `src/doc.md -> /repo/.thumbgate/tdd-gate.json` resolves to `/repo/.thumbgate/tdd-gate.json` even before `tdd-gate.json` exists on disk.
     - `deepestExistingDir(dir)`: resolves `path.dirname` up from `existingRealPath(dir)` until `fs.existsSync(cur) && fs.statSync(cur).isDirectory()`, then returns `existingRealPath(cur)`.
     - `cwd = deepestExistingDir(rawCwd)`.
     - `resolveRepoRootForDir(dir)`: wraps everything in `try/catch` (returning `null` on bare repos, `.git/` internals, or `git` exit 128). Resolves `existingDir = deepestExistingDir(dir)`; if `!outsideAnyRepo(existingDir)` (`scripts/project-identity.js`), checks `resolveGitToplevelFast(existingDir)` and falls back when `null` to `execFileSync('git', ['-C', existingDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim()`; returns `existingRealPath(toplevel)` when inside a git repo, or `null` when outside any repo.
     - For edit targets: anchor relative `filePath` to `cwd` (`path.resolve(cwd, filePath)`), normalize with `existingRealPath`, and compute `targetRepoRoot = resolveRepoRootForDir(path.dirname(realTarget))`.
     - For `Bash` test commands (`resolveBashRepoRoot(matchEntry, payload, cwd, env)`): operates on `{ effectiveCwd, unwrappedSegment }` frozen at the exact matched segment (never affected by subsequent `cd`s in later statements or trailing `&& cd`!):
       - Strip unspaced and spaced shell redirections (`(?:[0-9]*&?>>?|[0-9]*<&?|<<<?)\s*(?:"[^"]*"|'[^']*'|\S+)` and `<<-?\s*(?:"[^"]*"|'[^']*'|\S+)`), leading `VAR=val`, `env` (plus `-C <dir>`, `-u <var>`, `-i`), `timeout` (plus `-s <sig>`, `-k <dur>`, `<dur>`).
       - Strip runner tokens aligned identically with Step 3: package managers (`npm`, `pnpm`, `yarn`, `bun`) and only immediately following `exec` / `run <script>` (so `vitest run /tmp/trivial.test.ts` NEVER consumes `/tmp/trivial.test.ts` as `<script>`!); runner launchers (`npx`, `uv run`, `python[3]? -m`, `bundle exec`); and test runner binaries/subcommands (`node`, `deno`, `pytest`, `unittest`, `go`, `cargo`, `nextest`, `vitest`, `jest`, `mocha`, `ava`, `playwright`, `tsx`, `rspec`, `rake`, `mvn`, `gradle`, `gradlew`, `dotnet`, `phpunit`, `mix`, `swift`, `ctest`, `make`, and subcommand `test`/`t`), npm scopes (`@scope/pkg`), and value tokens of space-separated non-target flags (`-k`, `-m`, `-w`, `--workspace`, `--filter`, `-t`, `-run`, `-p`, `--package`, `--grep`, `-g`, `--testNamePattern`, `--testPathPattern`, `--reporter`, `--project`, `--tag`, `-s`, `--junitxml`, `--basetemp`, `-coverprofile`, `--outputFile`, `--output`, `-o`, `--coverage.reportsDirectory`, `--coverageDirectory`, `--target-dir`, `--html`, `--root`, `--junit-xml`, `--out-dir`, `--test-reporter`, `--test-reporter-destination`, `--test-name-pattern`, `--config`, `-c`, `--require`, `-r`, `--import`, `--loader`, `--env-file`, `--conditions`), plus unknown `--flag=val` options (preserving `--prefix=...`, `--manifest-path=...`, `--rootdir=...`).
       - **Priority 1 (Runner-level path/dir targets)**: Inspect `--prefix[=]<dir>`, `--manifest-path[=]<file>`, `--rootdir[=]<dir>`, and remaining non-flag positional tokens that look like filesystem paths (contain `/` or `.`, or resolve to an existing file/dir under `effectiveCwd`). Resolve each relative to `effectiveCwd` (taking `path.dirname(p)` when `fs.statSync(p).isFile()`). If ANY explicit path target was present: if ANY resolves outside a git repo (`resolveRepoRootForDir(...) === null`) OR targets resolve to >1 distinct git repo root, return **`null`**; otherwise return their unique `targetRepoRoot`.
       - **Priority 2 (`cd` / `effectiveCwd`)**: If no explicit runner-level path target was present and `effectiveCwd !== cwd` (due to `cd`), return `resolveRepoRootForDir(effectiveCwd)` (returning `null` if outside any repo).
       - **Priority 3 (Fallback)**: When neither runner-level targets nor `cd` are present, return `resolveRepoRootForDir(cwd)`. Only if that is `null` AND `env.CLAUDE_PROJECT_DIR` is set AND (`!payload.cwd` OR `cwd` is an ancestor of `existingRealPath(env.CLAUDE_PROJECT_DIR)`), return `resolveRepoRootForDir(env.CLAUDE_PROJECT_DIR)`; otherwise return `null`.
   - **Config Precedence & Merging (`loadConfig(targetRepoRoot, options)`)**:
     - `DEFAULTS = { windowMinutes: 120, mode: 'block' }`.
     - When `targetRepoRoot` is known, check `[targetRepoRoot]` **only** (never falling back to `options.projectDir` or `cwd` from another repository). Only when `targetRepoRoot === null`, check deduplicated `[options.projectDir, cwd]`.
     - Read Tier 3 (`<root>/config/pr-discipline.json`) and Tier 2 (`<root>/.thumbgate/tdd-gate.json`) across candidate roots.
     - Precedence for `enabled` (highest to lowest):
       1. `env.THUMBGATE_TDD_GATE`: `'0'|'false'|'off'` forces `enabled: false`; `'1'|'true'|'on'` forces `enabled: true`.
       2. First `<root>/.thumbgate/tdd-gate.json` with `typeof localCfg.enabled === 'boolean'`.
       3. First `<root>/config/pr-discipline.json` where `(cfg.enabled === true || env.THUMBGATE_PR_DISCIPLINE === '1') && tddGate.enabled === true`.
       4. Otherwise `enabled: false`.
     - Merge `windowMinutes` and `mode`: `DEFAULTS` -> Tier 3 (`tddGate`) -> Tier 2 (`.thumbgate/tdd-gate.json`) -> `env.THUMBGATE_TDD_MODE` (`'warn'|'block'`). Validate `Number.isFinite(Number(v)) && Number(v) > 0` for `windowMinutes` (else `120`) and `'warn'|'block'` for `mode` (else `'block'`).
   - **Session & Project Keying (`sessionLedgerId(payload, targetRepoRoot, options)`)**:
     - `projectKey = resolveLocalProject(targetRepoRoot || cwd).projectKey` (`scripts/project-identity.js`).
     - Explicit `sessionKey`: `payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || (payload.session && payload.session.id) || env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CODEX_SESSION_ID || env.CURSOR_SESSION_ID || env.CURSOR_TRACE_ID || env.THUMBGATE_SESSION_ID`.
     - Read-only fallback when absent: `anon-${sha256(projectKey).slice(0, 10)}` (expires via `windowMinutes`; documented trade-off in Risks).
     - Ledger file: `path.join(realLedgerDir, 'tdd-' + sha256(`${projectKey}::${sessionKey}`).slice(0, 16) + '.json')`, where `realLedgerDir = existingRealPath(env.THUMBGATE_TDD_LEDGER_DIR || env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'pr-discipline'))`.
   - **Lossless Target Entry Extraction & Two-Tier Case-Safe Tamper Guard**:
     - `isChangedEditPayload(obj)` (**used strictly in `PostToolUse`, NEVER to drop entries in `PreToolUse`**): inspects `new_string`, `new_str`, `replacement`, `new_source`, `content`, `file_text`, `text`, `patch`, `diff`; requires at least one string field with `.trim().length > 0`, AND compares against `old_string ?? old_str` (`oldVal !== undefined && newVal !== undefined && oldVal === newVal` -> `false`). Never defaults missing fields to `'ok'`.
     - `extractTargetEntries(toolName, toolInput)`: lossless on `PreToolUse` — returns every entry with a non-empty `filePath` (including `edit_mode === 'delete'`, empty `Write`, empty `new_string`), normalizing nested `MultiEdit.edits[]` items (`e.file_path || e.path || e.filePath || e.target_file || e.notebook_path || toolInput.file_path`) and `NotebookEdit` (`toolInput.notebook_path || toolInput.notebookPath || toolInput.file_path`), and annotating `nonNoop` for `PostToolUse` use only (`Write`: non-whitespace `content ?? file_text ?? text`; `Edit` / `MultiEdit`: `isChangedEditPayload`; `NotebookEdit`: `edit_mode !== 'delete' && isChangedEditPayload`).
     - Case-folded path helper on `darwin`/`win32`.
     - **Global runtime tamper guard (`isGlobalRuntimeProtectedPath`)** — checked BEFORE per-repo `!config.enabled` (unless `THUMBGATE_TDD_GATE` is `'0'|'false'|'off'`) and BEFORE `THUMBGATE_HOTFIX_BYPASS=1`: resolves `homeDir = env.HOME || env.USERPROFILE || os.homedir()`, protects `<realLedgerDir>/tdd-*.json`, `<realLedgerDir>/tdd-*.json.lock` (and descendants), `admin-overrides.json`, `admin-overrides.json.lock` (and descendants), `override-disabled-rules.json`, `override-allow-once.json`, `override-sessions.json`, `override-recent-blocks.json`, `override-removed-learned-rules.json`, `cache/project-identity.json`, `cache/platform-uuid`, `cache/machine-id`, and `machine-id` inside `realFeedbackDir` (`env.THUMBGATE_FEEDBACK_DIR || path.join(homeDir, '.thumbgate')`) and `realDashboardDir` (`adminOverride.dashboard.stateDir(env)`).
     - **Repo config tamper guard (`isRepoConfigProtectedPath`)** — checked when `config.enabled === true` and BEFORE `THUMBGATE_HOTFIX_BYPASS=1`: protects `<targetRepoRoot>/.thumbgate/tdd-gate.json` and `<targetRepoRoot>/config/pr-discipline.json` (normalized via `existingRealPath`).
     - Any tamper hit across any entry forces `selfProtect: true` and denies unconditionally with `[GATE:self-protect-tdd-gate]` (short-circuiting `warn` mode, `THUMBGATE_HOTFIX_BYPASS=1`, and `applyPersonOverrides`).
   - **Symmetric Path Classification (`isTestFile`, `isSourceFile`)**:
     - Compute `relPath` relative to `targetRepoRoot` (POSIX `/`); if `!targetRepoRoot` or `relPath === '' || relPath.startsWith('..') || path.isAbsolute(relPath)`, both `isTestFile` and `isSourceFile` return `false`.
     - `isExplicitTestFilename(relPath)`: `/\.(?:test|spec|e2e|integration)\.[a-z0-9]+$/i`, `/_(?:test|spec)\.[a-z0-9]+$/i`, `/(?:^|\/)test_[^/]+\.py$/i`, or **case-sensitive** `/(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|swift|php)$/`.
     - `isTestFile(filePath, targetRepoRoot)`: requires `inRepo`, NOT inside `/(?:^|\/)(?:fixtures?|__fixtures__|__mocks__)(?:\/|$)/i`, and a recognized code/notebook extension (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.sh`, `.bats`, `.ipynb`, case-insensitive). Evaluates `isExplicitTestFilename(relPath)` **first** (so `tests/setup-wizard.test.js`, `src/setup.test.ts`, `src/mocks/db.test.js`, `src/support/foo.test.js`, `src/helpers/format.test.js`, `models/user_spec.rb`, `tests/model.test.ipynb` ALL return `true`), then rejects non-test support files (`/(?:^|\/)(?:conftest\.py|__init__\.py|setup[^/]*(?:\/|$))/i` and `/(?:^|\/)(?:helpers?|test-utils?|common|mocks?|support)(?:\/|$)/i`), and otherwise returns `true` if inside a test dir (`^(?:tests?|__tests__|specs?|e2e)(?:\/|$)/i` or `(?:^|\/)(?:tests?|__tests__|e2e)(?:\/|$)/i`).
     - `isSourceFile(filePath, targetRepoRoot)`: returns `false` if `!inRepo`, `isTestFile`, `\.d\.ts$`, `\.(?:stories|bench)\.[a-z0-9]+$`, dot-configs (`/(?:^|\/)\.(?:eslintrc|prettierrc|babelrc|stylelintrc|lintstagedrc|commitlintrc)(?:\.[a-z0-9]+)?$/i`), repo-root exempt directories (`^(?:tests?|__tests__|specs?|e2e|docs|\.changeset|\.github|\.claude|\.cursor|\.agents|config|node_modules|dist|build|coverage|vendor|proof|evals|migrations|support|mocks|fixtures?|__fixtures__|__mocks__|test-utils?)(?:\/|$)/i`), monorepo package output dirs (`^packages\/[^/]+\/(?:dist|build|coverage)(?:\/|$)/i`), nested test-support files at **any depth** under `(?:tests?|__tests__|e2e)` (`/(?:^|\/)(?:tests?|__tests__|e2e)\/(?:.*\/)?(?:helpers?|test-utils?|common|support|mocks?|setup[^/]*)(?:\/|$)/i`, `/(?:^|\/)(?:tests?|__tests__|e2e)\/(?:.*\/)?(?:conftest|__init__)\.py$/i`, `/(?:^|\/)(?:__tests__|__mocks__|fixtures?|__fixtures__|test-utils?|node_modules|vendor)(?:\/|$)/i`), or config filenames (`/(?:^|\/)[^/]+\.config\.(?:js|mjs|cjs|ts|mts|cts)$/i`, `/(?:^|\/)(?:jest|vitest)\.setup\.[a-z0-9]+$/i`, `/(?:^|\/)(?:conftest|__init__)\.py$/i`). Production modules `src/support/*.ts`, `src/spec/*.ts`, `src/spec/helpers/parser.ts`, `src/config/*.ts`, `src/build/*.ts` remain protected. Returns `true` for recognized source extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.sh`, `.ipynb`, case-insensitive).
   - **Single-Pass Recursive POSIX Lexer & Test Command Detection (`parseTestCommand(command, { isFailure, exitCode, cwd, env })`)**:
     - Returns `{ matched: boolean, matches: [{ effectiveCwd, unwrappedSegment }] }`.
     - If `isFailure && (exitCode === 126 || exitCode === 127)`, return `{ matched: false, matches: [] }`.
     - **Step 1 (Single-pass recursive POSIX quote/escape/control-flow/heredoc lexer)**:
       - Inside single quotes `'...'`: POSIX rule — **NO `\` escaping** (only `'` closes `'...'`).
       - Inside double quotes `"..."`: handle `\"` and `\\` escapes; recursively descend into `$(...)` and `` `...` `` with an isolated quote stack so `echo "$(echo "a)") && npm test"` never closes prematurely.
       - Outside quotes: handle `\` escapes (including `\<newline>` continuations); recursively descend into `$(...)`, `` `...` ``, `(...)` subshells, and **command-position** `{ ...; }` brace groups (ignoring `{` inside `${VAR:-{}` or `echo {a,b}`), so operators inside substitutions never split outer statements! Treat `#` at token start as a line comment up to `\n`.
       - Outside quotes (depth 0): recognize redirection/pipe-stderr tokens (`[0-9]*>&[0-9-]+`, `[0-9]*<&[0-9-]+`, `&>>?`, `|&`) BEFORE splitting on `&`, so `&` in `2>&1` / `&>` never splits statements and `|&` tokenizes as `|`. Check `<<<` before `<<`; on `<<(-?)\s*(?:\\([^\s;|&<>'"]+)|(['"]?)([^\s;|&<>'"]+)\2)`, queue heredoc delimiter (`stripTabs`, `delim` with leading `\` stripped for `<<\EOF`) and keep lexing header line until `\n`, then consume body lines until `^\t*<delim>$` or `^<delim>$`.
       - Reject statements containing shell control-flow keywords (`if`, `then`, `elif`, `else`, `fi`, `for`, `while`, `until`, `do`, `done`, `case`, `esac`) in command position so `if false; then\nnpm test\nfi` never unlocks.
       - Split depth-0 text into statements terminated by `;`, `\n`, or `&` (`background: true` on `&`), and split each statement into `(op, segment)` tokens on `&&`, `||`, `|`. Unwrap single balanced outer `(...)` or `{ ...; }` wrappers.
     - **Step 2 (Frozen-Per-Match `effectiveCwd`, Explicit `isBenignSetup`, & Statement Execution Semantics)**:
       - `isBenignSetup(seg, curCwd)`: returns `true` ONLY for: (a) `:` or `true`, (b) `export VAR=val ...` (no `$(...)`/backticks), (c) pure `VAR=val` assignment, or (d) `cd` (to `homeDir`) / `cd <dir>` ONLY when `fs.statSync(path.resolve(curCwd, dir)).isDirectory() === true`.
       - Track `runningCwd` sequentially across statements and `&&` segments, snapshotting and restoring `runningCwd` across subshell `(...)` groups. Freeze `curCwd` **at the exact point each matched test segment executes** (never using trailing `cd`s from later segments or statements!), and collect every matched `{ effectiveCwd: curCwd, unwrappedSegment }` into `matches` (so multi-repo `cd repo-A && npm test && cd ../repo-B && npm test` unlocks both repos!).
       - Refuse any statement with `background === true` (`npm test &`).
       - On `isFailure === false`: for each statement, strip from first `||` onward. If `||` is present OR multiple `;`-statements exist alongside `&&`, require every earlier `&&` segment in that statement to satisfy `isBenignSetup` (and with `||`, require `export`/`true`/`:` only); otherwise evaluate all `|` segments.
       - On `isFailure === true`: inspect only the very first statement's first pipeline (`|`), skipping ONLY segments along an `&&` chain that satisfy `isBenignSetup(seg, curCwd)` up to the first test/failing segment.
     - **Step 3 (Prefix strip, no-`-n` `sh -c` unwrap, basename normalization, & runner match)**:
       - Strip leading `VAR=val` (respecting quoted values), `env` (plus `-C <dir>`, `-u <var>`, `-i`), `timeout` (plus `-s <sig>`, `-k <dur>`, `<dur>`) prefixes; unwrap `(?:\/[\w./-]+\/)?(?:sh|bash|zsh)\s+(?:-(?!n)[a-z]+\s+)*-(?!n)[a-z]*c(?:\s+--)?\s+<quoted-or-token>` recursively via Step-1 lexer (**rejecting `-n` `noexec`**, so `bash -nc 'npm test'` and `sh -n -c 'pytest'` never unwrap!); normalize executable token via `path.basename(bin)`; and match test runners (`npm (?:(?:--prefix(?:=|\s+)\S+|--workspace(?:=|\s+)\S+|-w\s+\S+|--silent|-s)\s+)*(?:test|t|run\s+test(?:$|[:_-](?!lint\b|typecheck\b|format\b)\S*))`, `pnpm (?:--filter(?:=|\s+)\S+\s+)?(?:(?:exec|run)\s+)?(?:test(?:$|[:_-](?!lint\b|typecheck\b|format\b)\S*)|vitest|jest|mocha)`, `yarn (?:workspace\s+\S+\s+)?(?:run\s+)?(?:test(?:$|[:_-](?!lint\b|typecheck\b|format\b)\S*)|vitest|jest|mocha)`, `npx (?:-y\s+)?(?:jest|vitest|mocha|ava|playwright\s+test|tsx\s+--test)`, `node(?:\s+(?:-(?:r|C)\s+(?:"[^"]*"|'[^']*'|\S+)|--(?:require|import|loader|env-file|conditions|test-name-pattern|test-reporter|test-reporter-destination)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--(?!eval\b|print\b|check\b)[\w-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?))*\s+--test(?:$|\s)`, `bun test`, `deno test`, `pytest`, `uv run pytest`, `python[3]? -m (?:pytest|unittest)`, `go test`, `cargo (?:nextest\s+run|test)`, `bundle exec rspec`, `rspec`, `rake test`, `mvn test`, `gradle test`, `./gradlew test`, `dotnet test`, `phpunit`, `mix test`, `swift test`, `ctest`, `make test`, `./node_modules/.bin/(?:jest|vitest|mocha)`), excluding `-h`, `--help`, `--version`, `-V`, `--list`, `--listTests`, `--collect-only`, `--co`, `--no-run` probes.
   - **Env-Aware Override & Dashboard Wiring**:
     - `isAdminOverrideActive(env)`: delegates to `adminOverride.isOverrideActive('tdd-gate')` ONLY when `env === process.env || (!env.THUMBGATE_FEEDBACK_DIR && !process.env.THUMBGATE_FEEDBACK_DIR && (!env.HOME || env.HOME === os.homedir()) && (!env.USERPROFILE || env.USERPROFILE === os.homedir()))`; otherwise reads `path.join(env.THUMBGATE_FEEDBACK_DIR || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate'), 'admin-overrides.json')` directly.
     - In `main('pre')`, if `r.deny` is true and `!r.selfProtect`: build ONE canonicalized `overridePayload = { ...payload, tool_name: toolName, tool_input: { ...toolInput } }`. For `MultiEdit`, attach `overridePayload.tool_input.files = r.violatingPaths` and strip `command`, `cmd`, `file_path`, `path`, `url` so `callOf()` hashes `JSON.stringify(toolInput)` scoped to `files + edits`. For `NotebookEdit`, set `overridePayload.tool_input.file_path = r.violatingPaths[0]` when `r.violatingPaths.length === 1`. Call `adminOverride.dashboard.applyPersonOverrides(JSON.stringify(denyObj), overridePayload, env)` and write the returned JSON **string** directly to stdout.
     - `mode: 'warn'` and `isAdminOverrideActive(env)` return `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: r.reason } }` (no `permissionDecision`, before `applyPersonOverrides`).
     - `THUMBGATE_HOTFIX_BYPASS=1` returns `{}` for non-tamper source edits.
   - **Bounded Ledger Schema, `withJsonStore`, Freshness Check, Interrupt-First `failed(payload)` + `isInterrupted(payload)`, and PostToolUse-Only Rotated GC**:
     - Ledger JSON schema: `{ version: 1, projectKey, sessionKey, windowMinutes, expiresAt, lastTestActivityAt, testsWritten: [/* max 10 { path, at } */], testsRun: [/* max 10 { command, failed, at } */] }`.
     - Freshness check in `evaluatePre`: `now - Number(entry.lastTestActivityAt || 0) <= config.windowMinutes * 60_000`.
     - `exitCodeOf(payload)`: extracts numeric `exit_code`/`exitCode`/`returnCode`/`code` from `toolResponse`, or falls back to parsing `/Exit code (\d+)/i` (or `127` on `/command not found/i`) from `payload.error` / `toolResponse?.stderr`.
     - `isInterrupted(payload)`: checked **before** `PostToolUseFailure`; returns `true` ONLY on harness signals: `payload.is_interrupt === true`, `payload.interrupted === true`, `toolResponse?.interrupted === true`, `toolResponse?.is_interrupt === true`, `exitCode === 130 || exitCode === 143`, `/\b(?:interrupted|aborted by user|cancelled by user|SIGINT|SIGTERM)\b/i.test(String(payload.error || ''))`, or exact user-abort phrases `/\b(?:aborted by user|cancelled by user)\b/i.test(String(toolResponse?.stderr || ''))` (NEVER matching `"connection interrupted"` or `"worker received SIGTERM"` in test stderr!).
     - `failed(payload)`: checks `hookEventName === 'PostToolUseFailure'`, non-empty `payload.error`, `toolResponse.is_error === true`, `toolResponse.isError === true`, `toolResponse.success === false`, `toolResponse.ok === false`, or numeric `exitCode !== 0`.
     - Ledger writes call `withJsonStore(file, (write) => { ... read/parse file with default fallback inside lock, mutate/cap arrays, write(next); })` (`scripts/file-ledger-lock.js`). On `THUMBGATE_LEDGER_BUSY`, perform up to 2 bounded retries (100ms apart) before failing open with a concise `process.stderr` notice (`tdd-gate: ledger busy, skipped test proof recording`).
     - **PostToolUse-only lock-safe rotated GC**: Runs **once** per `PostToolUse` invocation AFTER releasing `withJsonStore`'s active lock. Picks a random starting offset across other `tdd-*.json` files in `realLedgerDir`, wraps around up to 20 candidates, skips any file whose `.lock` dir exists, acquires `withFileLedgerLock(candidate + '.lock', ..., { waitForWriter: false })` (skipping on busy), reads `stat` and candidate JSON inside the lock (leaving corrupt/unparseable files untouched), and unlinks only if `Date.now() > Math.max(Number(entry.expiresAt) || 0, Number(entry.lastTestActivityAt || 0) + Math.max(Number(entry.windowMinutes || 120) * 2, 1440) * 60_000, stat.mtimeMs + 1440 * 60_000)`.

3. **Docs, Tests, and Changeset**:
   - `docs/guides/anti-babysitting-gates.md`: add `TDD gate (Red before Green)` row and hook wiring snippet alongside `scripts/three-strikes-gate.js`; update "Turn it on" to distinguish `tdd-gate`'s explicit opt-in (`THUMBGATE_TDD_GATE=1`, `.thumbgate/tdd-gate.json`, or `tddGate.enabled: true` in `config/pr-discipline.json` with `<!-- docs-ref-ignore -->`) and note Rust inline `#[cfg(test)]` modules, npm advisory-only caveat, and parent-dir `cd <repo>` caveat.
   - `tests/tdd-gate.test.js`: comprehensive unit + CLI (`pre`/`post` stdin/stdout) tests covering all classification rules, lossless `PreToolUse` blocking on `NotebookEdit` `delete` / empty `Write`, new files in non-existent subdirectories, dangling symlinks, monorepo test helpers, `MultiEdit` mixed tamper precedence & `files`-scoped `applyPersonOverrides`, parent-dir `cwd`, out-of-repo `/tmp` with `CLAUDE_PROJECT_DIR` NOT unlocking, bare-repo `resolveRepoRootForDir` `try/catch`, `Bash` repo resolution (`npx vitest run /tmp/trivial.test.ts`, `jest --coverageDirectory /tmp/cov`, `cd /tmp && pytest; cd /repo-A && true`, `npm test && cd /repo-B`, `cd repo-A && npm test && cd ../repo-B && npm test`), POSIX lexer (`if false; then\nnpm test\nfi`, `bash -nc 'npm test'`, `<<\EOF`, `echo "$(echo "a)") && npm test"`, `{ npm test; }`, `${VAR:-{}`), `isInterrupted` (harness `130` vs test stderr `"connection interrupted"` NOT aborted), `THUMBGATE_HOTFIX_BYPASS=1`, tamper guard (`[GATE:self-protect-tdd-gate]`) on `machine-id` / `cache/project-identity.json` / `admin-overrides.json.lock` / `override-sessions.json` / ledger / config, `withJsonStore` + PostToolUse-only rotated GC, and fail-open behavior.
   - `tests/metaclaw-features.test.js`: assert `'tdd-gate'` in `BUILTIN_PACKS`, `matchSkillPacks('tdd')` matching `'tdd-gate'`, negative checks proving `'run unit test'`, `'fix gate'`, and `'green deploy'` do NOT match `'tdd-gate'`, and `installSkillPackRules('tdd-gate')`.
   - `.changeset/tg-13-tdd-gate-rule-pack.md`: patch changeset.

## Alternatives Considered

### Alternative A: Standalone discipline gate (`scripts/tdd-gate.js`) vs. modifying `scripts/gates-engine.js`, `hooks/hooks.json`, and `auto-wire-hooks.js`

*   **Pros of standalone `scripts/tdd-gate.js`**: Opt-in without adding startup cost to `observe-tool-result` across all sessions, avoids cross-harness deadlocks on single-sided harnesses (Cursor `--shell-only`, MCP `gate_check`, Gemini, Forge), keeps npm bundle file counts at baseline, and matches `docs/guides/anti-babysitting-gates.md` (`three-strikes-gate.js`).
*   **Cons**: Requires explicit hook wiring in user/project `settings.json` (documented in `docs/guides/anti-babysitting-gates.md`), rather than running inside `thumbgate gate-check`.
*   **Decision**: Follow the `three-strikes-gate.js` standalone discipline-gate architecture (`TG-18`) paired with `'tdd-gate'` in `BUILTIN_PACKS` (`scripts/skill-packs.js`).

### Alternative B: Exact `['tdd']` trigger in `BUILTIN_PACKS` vs. modifying `matchSkillPacks` tokenization

*   **Pros of `triggers: ['tdd']`**: Zero risk of breaking existing skill-pack matching or RAG eval baselines; prevents 4-char substring false matches on `'gate'`, `'green'`, `'test'`.
*   **Cons**: Queries without the `'tdd'` token (e.g., `"red green refactor"`) will not match `'tdd-gate'` via `matchSkillPacks()`.
*   **Decision**: Keep `matchSkillPacks` unchanged and use `['tdd']` cleanly.

### Alternative C: Per-session locked ledger files (`tdd-<hash16>.json`) vs. single shared JSON ledger

*   **Pros of per-session-and-project ledger files**: Eliminates cross-session lock contention completely while `withJsonStore` + bounded retry protects parallel tool calls within the same session and PostToolUse-only rotated GC cleans expired files.
*   **Cons of single shared file**: Parallel calls from independent sessions compete on one lock.
*   **Decision**: Use per-session-and-project ledger files protected by `withJsonStore` and PostToolUse-only rotated GC.

### Alternative D: Sticky task window (`windowMinutes: 120`) vs. per-edit proof invalidation

*   **Pros of sticky task window**: Lets an agent write/run a test once and then implement across multiple production files cleanly without mid-task lockouts.
*   **Cons**: A single passing test or test write keeps production source unlocked for `windowMinutes` even after subsequent edits until the window expires.
*   **Decision**: Keep the 120-minute sticky window (matching `TG-13`'s requirement to block source edits when no test was written or run first in the task), and calibrate `BUILTIN_PACKS['tdd-gate']` rule wording accordingly.

## Risks & Mitigations

*   **Risk — Tampering with config, ledger, cache, `.claude/settings*.json`, or override/session files**: An agent could `Write` `{"enabled":false}` (or `.thumbgate/TDD-GATE.json` on macOS, or via a dangling symlink) or forge `cache/project-identity.json` / `machine-id` / `override-sessions.json`. **Mitigation**: Global runtime stores (`realLedgerDir`, `realFeedbackDir`, `realDashboardDir`, including `admin-overrides.json.lock`, `override-sessions.json`, `cache/project-identity.json`, `machine-id`) are protected unless `THUMBGATE_TDD_GATE=0`; repo configs are protected when `config.enabled === true`; both resolve dangling symlinks and emit `[GATE:self-protect-tdd-gate]` (ignoring `THUMBGATE_HOTFIX_BYPASS=1`, `warn` mode, and `applyPersonOverrides`, case-insensitive on `darwin`/`win32`). Known limit: standalone hooks do not inspect `Bash` shell redirections (`cat > ...`, `rm ...`) or `.claude/settings*.json` edits.
*   **Risk — Dashboard `allow-once` grant scope & upstream `admin-override.js` behavior**: `admin-override.js` `callOf()` hashes `file_path` for `Edit`/`Write` (authorizing edits to that `file_path` for 10m), while `MultiEdit` strips `file_path` and adds `files: r.violatingPaths` so it hashes full `files + edits`; `grantStorePath()` reads `process.env.THUMBGATE_FEEDBACK_DIR` whereas `dashboardPage.stateDir(env)` uses `env.HOME`; and parallel denials calling `applyPersonOverrides` invoke `admin-override.js`'s unlocked `writeJson` on `override-recent-blocks.json`. **Mitigation**: Documented here; `isAdminOverrideActive(env)` handles custom `env` cleanly.
*   **Risk — Workspace-parent cloud thread running bare `npm test` without `cd`**: If `payload.cwd` is the workspace parent (outside any git repo) and `CLAUDE_PROJECT_DIR` is a child repo, running a bare `npm test` without `cd` fails exit `1` and matches Priority 3 fallback. **Mitigation**: Documented in `anti-babysitting-gates.md`; operators should run `cd <repo> && npm test` or `npm --prefix <repo> test` in parent-dir threads.
*   **Risk — Quoted/escaped/control-flow/noexec/backgrounded commands or aborted runs falsely unlocking**: `if false; then\nnpm test\nfi`, `bash -nc 'npm test'`, `echo foo\; npm test`, `pytest <<< x`, `npm test &`, `cd /bad && npm test; true`, `node --test-reporter=tap`, `npx playwright install`, exit `126`/`127`, or user-interrupted runs could unlock source edits. **Mitigation**: Single-pass recursive POSIX lexer (outside-quote `\`, no `\` inside `'...'`, `#` comments, control-flow keyword rejection, recursive `$(...)` quote stack, `<<\EOF`, `-n` noexec rejection, background `&` rejection), explicit `isBenignSetup`, strict `node` `--test` matching, `playwright test` specificity, `126`/`127` exclusion, and harness-only `isInterrupted` before `PostToolUseFailure`.
*   **Risk — Recall limitation of `triggers: ['tdd']`**: Queries lacking the token `tdd` (e.g., `"red green refactor"`) do not match `'tdd-gate'` in `matchSkillPacks()`. **Mitigation**: Accepted to preserve precision against 4-char substring collisions; documented in `Alternatives Considered`.
*   **Risk — Anonymous cross-run sharing when `session_id` is omitted**: Harnesses omitting `session_id` fall back to `anon-${sha256(projectKey).slice(0, 10)}` for up to `windowMinutes` (120m). **Mitigation**: Explicit trade-off documented here; any harness supplying `session_id` / `conversation_id` is strictly isolated per session.
*   **Risk — Packaging disconnect between `BUILTIN_PACKS` and standalone hook script**: `scripts/skill-packs.js` ships in npm (`installSkillPackRules` registers advisory rules), while `scripts/tdd-gate.js` is a repo discipline gate like `scripts/three-strikes-gate.js`. **Mitigation**: Stated explicitly in `BUILTIN_PACKS['tdd-gate'].description` and `docs/guides/anti-babysitting-gates.md`.
*   **Risk — Unbounded ledger file accumulation or lock exhaustion**: **Mitigation**: PostToolUse-only rotated lock-safe GC (under `candidate + '.lock'` checking the entry's own `expiresAt` and `stat.mtimeMs` floor, leaving corrupt files untouched) and fail-open (`{}`) with stderr logging on lock exhaustion.

## Non-Functional Requirements

*   **Latency**: `tdd-gate` reads one bounded JSON file (`tdd-<hash16>.json`, capped at 10 recent entries per array) synchronously (<2ms on warm `project-identity.json` cache or out-of-repo paths via `outsideAnyRepo`; cold repo identity resolution spawns `git` once to warm the cache; GC runs only in `PostToolUse`).
*   **Safety & Rollback**: Opt-in by default; `THUMBGATE_TDD_GATE=0`, `THUMBGATE_HOTFIX_BYPASS=1`, `npx thumbgate unblock tdd-gate`, or dashboard disable/allow-once disables/lifts enforcement immediately; fails open on I/O or lock errors.
*   **Packaging**: `scripts/skill-packs.js` (`BUILTIN_PACKS['tdd-gate']`) ships in `package.json`; `scripts/tdd-gate.js` matches `scripts/three-strikes-gate.js` as a repo-level discipline gate without inflating the npm bundle file count.

## Files

Exact repository paths touched by this change:

*   `scripts/tdd-gate.js`
*   `scripts/skill-packs.js`
*   `docs/guides/anti-babysitting-gates.md`
*   `tests/tdd-gate.test.js`
*   `tests/metaclaw-features.test.js`
*   `.changeset/tg-13-tdd-gate-rule-pack.md`
