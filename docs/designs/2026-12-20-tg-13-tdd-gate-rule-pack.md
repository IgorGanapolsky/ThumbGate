# TG-13: TDD Gate as Built-in Rule Pack

*   **Author:** Antigravity (CTO session `antigravity-tg-13`)
*   **Status:** Proposed (Narrowed design matching `scripts/three-strikes-gate.js` + `scripts/skill-packs.js`)
*   **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

Agents routinely jump straight to editing production source code without writing or running a test first, producing untested changes and guess-fix loops. ThumbGate already ships built-in rule packs in `scripts/skill-packs.js` (`BUILTIN_PACKS`) and opt-in pre-action discipline gates in `scripts/` documented in `docs/guides/anti-babysitting-gates.md` (such as `scripts/three-strikes-gate.js` and `scripts/reply-discipline-gates.js`). This design adds `tdd-gate` as a built-in rule pack in `scripts/skill-packs.js` paired with a standalone, opt-in hook gate `scripts/tdd-gate.js` (`PreToolUse` + `PostToolUse` / `PostToolUseFailure`) that blocks file-edit tool calls targeting production source files inside a git repository until the current project session has recorded at least one test-file write/edit or test-command run within `windowMinutes` (default `120`, Red before Green).

## The Problem

1. ThumbGate's `BUILTIN_PACKS` (`stripe-integration`, `railway-deploy`, `database-migration`, `database-agent-safety`) provide advisory domain rules, with no built-in rule pack or enforcing hook gate for Test-Driven Development ("no production edit without a test written or run first").
2. Turning on an always-on edit block across all sessions would break non-TDD workflows and existing tests; `tdd-gate` must be opt-in (following the `anti-babysitting-gates.md` pattern), tamper-resistant for its own config/ledger/override files (including case-insensitive macOS/Windows paths), lock-safe under concurrent tool calls, isolated per project and session, and fail-open on unexpected errors.

## Goals

*   Register `'tdd-gate'` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) with exact non-colliding trigger `['tdd']` (length 3, avoiding `matchSkillPacks` 4-char substring collisions) so `listSkillPacks()`, `getSkillPack('tdd-gate')`, `matchSkillPacks()`, `installSkillPackRules('tdd-gate')`, and RAG evals expose the TDD rule pack with zero false-positive keyword pollution and zero npm bundle file-count growth.
*   Implement `scripts/tdd-gate.js` (`node scripts/tdd-gate.js pre` and `node scripts/tdd-gate.js post`) as a standalone opt-in `PreToolUse` / `PostToolUse` / `PostToolUseFailure` hook gate modeled on `scripts/three-strikes-gate.js`.
*   Resolve the git repository root independently for every edited target path (and from `Bash` test-command directory/path arguments, returning `null` if explicit out-of-repo paths are given) so parent-directory cloud threads and cross-repo edits evaluate without cross-repo config leaks or out-of-repo unlocks.
*   Record test proofs in bounded per-session-and-project ledger files (`<ledgerDir>/tdd-<hash16>.json`) using `withJsonStore(file, (write) => ...)` (`scripts/file-ledger-lock.js`), with lock-safe GC honoring each ledger's own `expiresAt`.
*   Document `tdd-gate` and its separate opt-in flags/hook configuration in `docs/guides/anti-babysitting-gates.md`, and support `mode: "warn"`, `THUMBGATE_HOTFIX_BYPASS=1`, `npx thumbgate unblock tdd-gate` (`admin-overrides.json`), and dashboard overrides (`adminOverride.dashboard.applyPersonOverrides`).

## Non-Goals

*   Modifying `scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `hooks/hooks.json`, `scripts/auto-wire-hooks.js`, `scripts/contextfs.js`, `scripts/admin-override.js`, `bin/cli.js`, or `package.json` — kept out of scope so existing default hook pipelines, single-sided harnesses (Cursor/MCP/Gemini/Forge), and npm bundle-size ratchets remain untouched.
*   Parsing `Bash` commands for inline shell file writes (`cat > src/app.js` or `rm tdd-*.json`) — documented as a known standalone-hook boundary.
*   Enforcing `tdd-gate` on out-of-repo scratch files (outside any git repo), or AST/coverage attribution verifying that a test asserts on the exact edited function.

## Critical User Journeys (CUJs)

### CUJ 1: Source edit blocked before test, allowed after Red test write or run

*   **Given**: `tdd-gate` is enabled (`THUMBGATE_TDD_GATE=1`, `<root>/.thumbgate/tdd-gate.json` `{"enabled": true}`, or `(cfg.enabled === true || THUMBGATE_PR_DISCIPLINE=1) && tddGate.enabled === true` in `<root>/config/pr-discipline.json`) and wired via `scripts/tdd-gate.js pre|post`, with no prior test activity in the session for that repo.
*   **When**: The agent invokes `Edit` / `Write` / `MultiEdit` / `NotebookEdit` (or a canonical alias like `write_file` / `edit_file`) on `scripts/feature.js` (or by absolute path `/workspace/repo-B/src/app.js`).
*   **Then**: `scripts/tdd-gate.js pre` denies the call with `[GATE:tdd-gate] ...` (and runs `applyPersonOverrides` so `override-recent-blocks.json` records it for the dashboard). After the agent writes a non-empty test (`Write` with non-whitespace `content`, `Edit`/`MultiEdit` with non-empty change across recognized edit fields and `old !== new`, `NotebookEdit` with `edit_mode !== 'delete'` and non-whitespace `new_source`, recording `testsWritten` on `PostToolUse`) or runs `node --test tests/feature.test.js` / `cd repo-B && npm test` (including a failing Red run via `PostToolUseFailure` or non-zero `PostToolUse` exit code, excluding `126`/`127` and interrupted runs, recording `testsRun`), a subsequent edit to `scripts/feature.js` is allowed.

### CUJ 2: Docs, root configs, test helpers, and test files remain unblocked (while fixtures/out-of-repo runs do not unlock source edits)

*   **Given**: `tdd-gate` is enabled with no prior test activity.
*   **When**: The agent edits `README.md`, `vitest.config.ts`, `.eslintrc.js`, `.lintstagedrc.json`, `src/types.d.ts`, `src/Button.stories.tsx`, `src/perf.bench.ts`, `config/gates/default.json`, `.changeset/foo.md`, `tests/helpers/setup.js`, `tests/conftest.py`, `src/helpers/format.test.js`, or `tests/feature.test.js`.
*   **Then**: `pre` allows all of them immediately. Note that `src/config/auth.ts` and `src/build/compiler.ts` ARE treated as production source (only repo-root `config/`, `docs/`, `build/`, `dist/` are exempt). Real test files inside the repo (`tests/feature.test.js`, `src/helpers/format.test.js`) record `testsWritten` on successful `PostToolUse`, whereas `tests/fixtures/fake.test.js`, `tests/__mocks__/db.test.js`, `tests/conftest.py`, `tests/support/env.js`, empty/no-op edits, files outside any git repo, and out-of-repo `Bash` test runs (`cd /tmp && pytest`) do NOT unlock repo source edits.

### CUJ 3: Escape hatches, non-overridable tamper guard, and fail-open behavior

*   **Given**: `tdd-gate` is enabled for the target repo and blocking a production source edit.
*   **When**: The operator runs `npx thumbgate unblock tdd-gate --reason "hotfix"`, clicks "Allow once" / "Disable for 1 hour" in `thumbgate dashboard` (`applyPersonOverrides`), sets `THUMBGATE_HOTFIX_BYPASS=1`, sets `THUMBGATE_TDD_GATE=0`, or configures `mode: "warn"`; conversely, if an agent tries to edit `.thumbgate/tdd-gate.json` (or `.thumbgate/TDD-GATE.json` on macOS), `config/pr-discipline.json`, `<ledgerDir>/tdd-*.json(.lock/*)`, or `admin-overrides.json` / `override-disabled-rules.json` / `override-allow-once.json` (even if `THUMBGATE_HOTFIX_BYPASS=1` is set).
*   **Then**: Operator overrides/hotfix/warn allow production source edits (emitting `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }` with **no** `permissionDecision` field); agent edits to protected config/ledger/override files when `tdd-gate` is active are denied unconditionally with `[GATE:self-protect-tdd-gate]` (ignoring `THUMBGATE_HOTFIX_BYPASS=1` and `applyPersonOverrides`); repos where `tdd-gate` is disabled remain free to edit `config/pr-discipline.json`; and unexpected ledger I/O errors fail open (`{}`).

## Plan (Technical Architecture)

```text
  PreToolUse (Edit | Write | MultiEdit | NotebookEdit)
       │
       ▼
  scripts/tdd-gate.js pre
       │
       ├── evaluate each target entry independently against its own targetRepoRoot & loadConfig(targetRepoRoot):
       │     ├── !config.enabled ──► entry passes (unrelated repos stay untouched)
       │     ├── isProtectedTddPath(path, targetRepoRoot) ──► deny ([GATE:self-protect-tdd-gate], ignores THUMBGATE_HOTFIX_BYPASS)
       │     ├── THUMBGATE_HOTFIX_BYPASS=1 ──► entry passes
       │     ├── !isSourceFile(path, targetRepoRoot) ──► entry passes
       │     ├── per-repo-session ledger <ledgerDir>/tdd-<hash16>.json has fresh proof ──► entry passes
       │     └── otherwise ──► collect violation (respecting mode=='warn' or admin-overrides.json)
       └── on deny violation: pass through adminOverride.dashboard.applyPersonOverrides (records recent block & honors allow-once/disable-rule)

  PostToolUse (Edit | Write | MultiEdit | NotebookEdit | Bash) / PostToolUseFailure (Bash)
       │
       ▼
  scripts/tdd-gate.js post
       │
       ├── isInterrupted(payload) ──► return {} (zero ledger I/O)
       ├── hookEventName !== 'PostToolUseFailure' && !failed(payload) && Edit-like:
       │     └── for each non-noop/non-empty target entry where config.enabled && isTestFile(path, targetRepoRoot) ──► withJsonStore append testsWritten
       └── Bash && isTestCommand(cmd, { isFailure, exitCode }):
             └── resolveBashRepoRoot(cmd, cwd, env); if targetRepoRoot && config.enabled ──► withJsonStore append testsRun
```

### Detailed Implementation Plan

1. **Add `'tdd-gate'` to `BUILTIN_PACKS` in `scripts/skill-packs.js`**:
   - Add `'tdd-gate'` entry with:
     - `name`: `'tdd-gate'`
     - `description`: `'TDD gate: require a test write or test run before editing production source files (Red before Green). Installs advisory rules via contextfs; pair with scripts/tdd-gate.js in a ThumbGate checkout for PreToolUse enforcement.'`
     - `triggers`: `['tdd']` (exact 3-char token, avoiding `matchSkillPacks` bidirectional `>= 4`-char substring matches on `'gate'`, `'green'`, `'before'`, `'test'`, `'driven'`).
     - `rules`: 4 NEVER/ALWAYS TDD rules (`Red before Green`, `write a failing test or run the relevant test suite first`, `re-run tests after editing production source`, `never bypass by deleting/skipping failing tests`).
     - `packTemplate`: `{ namespaces: ['memoryError', 'memoryLearning', 'rules'], maxItems: 8, maxChars: 6000, queryPrefix: 'tdd red-green failing test before source edit' }`.

2. **Create `scripts/tdd-gate.js`** (modeled on `scripts/three-strikes-gate.js`):
   - **Payload Normalization**:
     - Normalize `toolName = payload.tool_name || payload.toolName || ''`, `toolInput = payload.tool_input || payload.toolInput || {}`, `hookEventName = payload.hook_event_name || payload.hookEventName || ''`, `toolResponse = payload.tool_response || payload.toolResponse || null`, and run `canonicalizeToolCall(toolName, toolInput)` (`scripts/harness-tool-names.js`).
   - **Unified `cwd` & Per-Target `repoRoot` Resolution**:
     - `rawCwd = options.projectDir || options.cwd || payload.cwd || (Array.isArray(payload.workspace_roots) && payload.workspace_roots[0]) || env.CLAUDE_PROJECT_DIR || process.cwd()`.
     - Self-contained `existingRealPath(candidate)`: walks missing segments up to the deepest existing ancestor, calls `fs.realpathSync`, and appends remaining segments (fixing macOS `/tmp` vs `/private/tmp` and `/var` vs `/private/var` symlinks; falls back safely to `path.resolve(candidate)` on errors).
     - `cwd = existingRealPath(rawCwd)`.
     - `resolveRepoRootForDir(dir)`: if `!outsideAnyRepo(dir)` (`scripts/project-identity.js`), checks `resolveGitToplevelFast(dir)` and falls back when `null` (worktrees/custom git config) to `execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim()`; returns `existingRealPath(toplevel)` when inside a git repo, or `null` when outside any repo.
     - For edit targets: anchor relative `filePath` to `cwd` (`path.resolve(cwd, filePath)`), normalize with `existingRealPath`, and compute `targetRepoRoot = resolveRepoRootForDir(path.dirname(realTarget))`.
     - For `Bash` test commands (`resolveBashRepoRoot(command, cwd, env)`): extract explicit filesystem path/dir args (`cd <dir>`, `--prefix[=]<dir>`, `--manifest-path[=]<file>`, and existing relative/absolute path tokens under `cwd`, skipping non-path npm scopes like `@scope/pkg`; taking `path.dirname(p)` when `fs.statSync(p).isFile()`). If explicit path args were present, return the first `resolveRepoRootForDir(...)` that is non-null, or **`null`** if all explicit paths are outside any git repo (so `cd /tmp && pytest` never falls back to `cwd`). Only when the command has no explicit path/dir args, fall back to `resolveRepoRootForDir(cwd) || (outsideAnyRepo(cwd) && env.CLAUDE_PROJECT_DIR ? resolveRepoRootForDir(existingRealPath(env.CLAUDE_PROJECT_DIR)) : null)`.
   - **Config Precedence & Merging (`loadConfig(targetRepoRoot, options)`)**:
     - `DEFAULTS = { windowMinutes: 120, mode: 'block' }`.
     - Candidate roots when `targetRepoRoot` is known: `[options.projectDir, targetRepoRoot]` ONLY (never falling back to a different repo's `cwd`!). When `targetRepoRoot` is `null` (e.g., global env check), check `[options.projectDir, cwd]`.
     - Read Tier 3 (`<root>/config/pr-discipline.json`) across candidate roots (first matching file wins) and Tier 2 (`<root>/.thumbgate/tdd-gate.json`) across candidate roots (first matching file wins).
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
     - Ledger file: `path.join(realLedgerDir, 'tdd-' + sha256(`${projectKey}::${sessionKey}`).slice(0, 16) + '.json')`, where `realLedgerDir = existingRealPath(env.THUMBGATE_TDD_LEDGER_DIR || env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || os.homedir(), '.thumbgate', 'pr-discipline'))`.
   - **Target Entry Extraction, Cross-Harness No-op Check, & Case-Safe Tamper Guard**:
     - `isChangedEditPayload(obj)`: inspects `new_string`, `new_str`, `replacement`, `content`, `file_text`, `text`, `patch`, `diff`; requires at least one string field with `.trim().length > 0`, AND compares against `old_string ?? old_str` (`oldVal !== undefined && newVal !== undefined && oldVal === newVal` -> `false`). Never defaults missing fields to `'ok'`.
     - `extractTargetEntries(toolName, toolInput)`:
       - `Write`: `[{ filePath: toolInput.file_path, nonNoop: String(toolInput.content ?? toolInput.file_text ?? toolInput.text ?? '').trim().length > 0 }]`.
       - `Edit`: `[{ filePath: toolInput.file_path, nonNoop: isChangedEditPayload(toolInput) }]`.
       - `MultiEdit`: maps each `e` in `toolInput.edits` to `{ filePath: e.file_path || e.path || e.filePath || e.target_file || toolInput.file_path, nonNoop: isChangedEditPayload(e) }`.
       - `NotebookEdit`: `[{ filePath: toolInput.notebook_path || toolInput.notebookPath || toolInput.file_path, nonNoop: toolInput.edit_mode !== 'delete' && String(toolInput.new_source ?? '').trim().length > 0 }]`.
     - `isProtectedTddPath(filePath, { cwd, projectDir, targetRepoRoot, realLedgerDir, env })`: normalizes via `existingRealPath(path.resolve(cwd, filePath))` and uses case-folded comparison on `darwin` / `win32`. When `config.enabled` is true for that entry (or target sits inside `realLedgerDir`/`realFeedbackDir`/`realDashboardDir`), protects:
       - `<root>/.thumbgate/tdd-gate.json` and `<root>/config/pr-discipline.json` across `[projectDir, targetRepoRoot]`
       - `<realLedgerDir>/tdd-*.json` and any path inside `<realLedgerDir>/tdd-*.json.lock/`
       - `admin-overrides.json`, `override-disabled-rules.json`, and `override-allow-once.json` inside `realFeedbackDir` (`env.THUMBGATE_FEEDBACK_DIR || path.join(env.HOME || os.homedir(), '.thumbgate')`) AND `realDashboardDir` (`adminOverride.dashboard.stateDir(env)`).
     - Denied unconditionally with `[GATE:self-protect-tdd-gate]` (ignoring `THUMBGATE_HOTFIX_BYPASS=1` and bypassing `applyPersonOverrides`).
   - **Path Classification (`isTestFile`, `isSourceFile`)**:
     - Compute `relPath` relative to `targetRepoRoot` (POSIX `/`); if `!targetRepoRoot` or `relPath === '' || relPath.startsWith('..') || path.isAbsolute(relPath)`, both `isTestFile` and `isSourceFile` return `false`.
     - `isExplicitTestFilename(relPath)`: `/\.(?:test|spec|e2e|integration)\.[a-z0-9]+$/i`, `/_test\.[a-z0-9]+$/i`, `/(?:^|\/)test_[^/]+\.py$/i`, or **case-sensitive** `/(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|swift|php)$/`.
     - `isTestFile(filePath, targetRepoRoot)`: requires `inRepo`, NOT inside `/(?:^|\/)(?:fixtures?|__fixtures__|__mocks__|mocks?|support)(?:\/|$)/i` and NOT matching `/(?:^|\/)(?:conftest\.py|setup\.[a-z0-9]+)$/i`, and a recognized code/notebook extension (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.ipynb`, case-insensitive). Returns `true` if `isExplicitTestFilename(relPath)`, OR if inside a test root (`/(?:^|\/)(?:tests?|__tests__|specs?|e2e)(?:\/|$)/i`) and NOT inside `/(?:^|\/)(?:helpers?|test-utils?)(?:\/|$)/i`.
     - `isSourceFile(filePath, targetRepoRoot)`: returns `false` if `!inRepo`, `isTestFile`, `\.d\.ts$`, `\.(?:stories|bench)\.[a-z0-9]+$` (UI stories/benchmarks), dot-configs (`/(?:^|\/)\.(?:eslintrc|prettierrc|babelrc|stylelintrc|lintstagedrc|commitlintrc)(?:\.[a-z0-9]+)?$/i`), repo-root exempt directories (`^(?:docs|\.changeset|\.github|\.claude|\.cursor|\.agents|config|node_modules|dist|build|coverage|vendor|proof|evals|migrations)(?:\/|$)/i`), nested test/mock/fixture/support/node_modules/vendor dirs (`/(?:^|\/)(?:tests?|__tests__|specs?|e2e|__mocks__|fixtures?|__fixtures__|test-utils?|mocks?|support|node_modules|vendor)(?:\/|$)/i`), or config filenames (`/(?:^|\/)[^/]+\.config\.(?:js|mjs|cjs|ts|mts|cts)$/i`, `/(?:^|\/)(?:jest|vitest)\.setup\.[a-z0-9]+$/i`, `/(?:^|\/)conftest\.py$/i`). Returns `true` for recognized source extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.sh`, `.ipynb`, case-insensitive).
   - **Single-Pass Quote-Aware Test Command Detection (`isTestCommand(command, { isFailure, exitCode })`)**:
     - If `isFailure && (exitCode === 126 || exitCode === 127)`, return `false`.
     - **Step 1 (Single-pass quote/heredoc/statement lexer)**: Scan character-by-character tracking `'...'`, `"..."`, and `\` escapes. Only outside quotes: detect `<<(-?)\s*(['"]?)(\w+)\2` heredocs (consuming subsequent lines until a full line matching `^\t*\3$` or `^\3$`), split into `;` / `&` / `\n`-separated statements, and split each statement into `(op, segment)` tokens on `&&`, `||`, `|`.
     - **Step 2 (Statement execution semantics)**:
       - On `isFailure === false`: for each statement, evaluate up to the first `||` (if any). Ignore segments preceded by `||`. If a statement uses `&&`, only allow `&&`-chained test segments when every earlier segment in that `&&` chain is an unconditional benign setup command (`export ...`, `true`, `:`, or `cd <dir>` **only when no `||` exists in the statement** — so `cd /bad && npm test || true` and `false && npm test; true` never unlock, while `cd pkg && npm test` and `npm test || true` do).
       - On `isFailure === true`: inspect only the very first statement's first segment (never skipping `cd`, `false`, or probes; stripping only leading `VAR=val`, `env`, and `timeout (?:-s\s+\S+\s+)?\S+` prefixes).
     - **Step 3 (Prefix strip, lexer-based `sh -c` unwrap, basename normalization, & runner match)**:
       - Strip leading `VAR=val`, `env`, `timeout` prefixes; unwrap `(?:\/[\w./-]+\/)?(?:sh|bash|zsh)\s+-(?:[a-z]*c)\s+<quoted-or-token>` using the Step-1 quote lexer (handling nested/escaped quotes safely) recursively; normalize the executable token via `path.basename(bin)` (covering `.venv/bin/pytest`, `/opt/homebrew/bin/npm`, `/usr/local/bin/node`); and match test runners (`npm (?:(?:--prefix(?:=|\s+)\S+|--silent)\s+)*(?:test|t|run\s+test(?:$|[:_-](?!lint\b|typecheck\b|format\b)\S*))`, `pnpm (?:--filter(?:=|\s+)\S+\s+)?(?:(?:exec|run)\s+)?(?:test(?:$|[:_-](?!lint\b|typecheck\b|format\b)\S*)|vitest|jest|mocha)`, `yarn (?:workspace\s+\S+\s+)?(?:run\s+)?(?:test(?:$|[:_-](?!lint\b|typecheck\b|format\b)\S*)|vitest|jest|mocha)`, `npx (?:-y\s+)?(?:jest|vitest|mocha|ava|playwright\s+test|tsx\s+--test)`, `node (?:\s+(?:-(?:r|C)\s+\S+|--(?:require|import|loader|env-file|conditions|test-name-pattern)(?:=\S+|\s+\S+)|--(?!eval\b|print\b|check\b)[\w-]+(?:=\S+)?))*\s+--test\b`, `bun test`, `deno test`, `pytest`, `uv run pytest`, `python[3]? -m (?:pytest|unittest)`, `go test`, `cargo (?:nextest\s+run|test)`, `bundle exec rspec`, `rspec`, `rake test`, `mvn test`, `gradle test`, `./gradlew test`, `dotnet test`, `phpunit`, `mix test`, `swift test`, `ctest`, `make test`, `./node_modules/.bin/(?:jest|vitest|mocha)`), excluding `--help`, `--version`, `-V`, `--list`, `--listTests`, `--collect-only`, `--no-run` probes.
   - **Env-Aware Override & Dashboard Wiring**:
     - `isAdminOverrideActive(env)` checks unexpired `'tdd-gate'` in `path.join(env.THUMBGATE_FEEDBACK_DIR || path.join(env.HOME || os.homedir(), '.thumbgate'), 'admin-overrides.json')`.
     - In `main('pre')`, if `r.deny` is true and `!r.selfProtect`, normalize a copy of `payload` so `tool_input.file_path` falls back to `r.firstTargetPath` when missing (`NotebookEdit`/`MultiEdit`), then pass the `PreToolUse` deny JSON through `adminOverride.dashboard.applyPersonOverrides(json, normalizedPayload, env)` so dashboard `override-recent-blocks.json`, `override-disabled-rules.json`, and `override-allow-once.json` work consistently! (`mode === 'warn'` and `isAdminOverrideActive(env)` return `additionalContext` before `applyPersonOverrides` so they never consume a one-time grant.)
   - **Bounded Ledger Schema, `withJsonStore`, Interrupt-First `failed(payload)`, and Lock-Safe GC**:
     - Ledger JSON schema: `{ version: 1, projectKey, sessionKey, windowMinutes, expiresAt, lastTestActivityAt, testsWritten: [/* max 10 { path, at } */], testsRun: [/* max 10 { command, failed, at } */] }`.
     - `isInterrupted(payload)`: `payload.is_interrupt === true || toolResponse?.interrupted === true`, checked **before** `PostToolUseFailure`.
     - `failed(payload)`: checks `hookEventName === 'PostToolUseFailure'`, non-empty `payload.error`, `toolResponse.is_error === true`, `toolResponse.isError === true`, `toolResponse.success === false`, `toolResponse.ok === false`, or numeric `exit_code`/`exitCode`/`returnCode`/`code !== 0`.
     - `recordResult(payload, options)`: returns `null` immediately if `isInterrupted(payload)`. For edit tools: rejects `PostToolUseFailure` and `failed(payload)`, checks each target entry independently (`nonNoop && cfg.enabled && isTestFile(p, targetRepoRoot)`), and updates that repo-session's ledger. For `Bash`: resolves `targetRepoRoot = resolveBashRepoRoot(...)`; if non-null and `cfg.enabled` and `isTestCommand(...)`, updates that repo-session's ledger.
     - Ledger writes call `withJsonStore(file, (write) => { ... read/parse file with defaultValue fallback, mutate/cap arrays, write(next); })` (`scripts/file-ledger-lock.js`) wrapped in a bounded retry loop (up to 400ms total wait via `Atomics.wait` on `THUMBGATE_LEDGER_BUSY` before failing open).
     - **Lock-safe GC**: Opportunistically scans up to 20 other `tdd-*.json` files in `realLedgerDir`, skips any file whose `.lock` dir exists, acquires `withFileLedgerLock(candidate + '.lock', ..., { waitForWriter: false })` (skipping on busy), reads the candidate JSON inside the lock (leaving corrupt/unparseable files untouched), and unlinks only if `Date.now() > Math.max(Number(entry.expiresAt) || 0, Number(entry.lastTestActivityAt || 0) + Math.max(Number(entry.windowMinutes || 120) * 2, 1440) * 60_000)`.
   - **CLI Output (`main(mode, options)`)**:
     - `deny` (`!selfProtect`) -> `applyPersonOverrides(...)` output.
     - `deny` (`selfProtect: true`) -> `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.reason } }`.
     - `warn` -> `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: r.reason } }` (no `permissionDecision` field).
     - `allow` / `post` -> `{}`.

3. **Docs, Tests, and Changeset**:
   - `docs/guides/anti-babysitting-gates.md`: add `TDD gate (Red before Green)` row and hook wiring snippet alongside `scripts/three-strikes-gate.js`; update "Turn it on" to distinguish `tdd-gate`'s explicit opt-in (`THUMBGATE_TDD_GATE=1`, `.thumbgate/tdd-gate.json`, or `tddGate.enabled: true` in `config/pr-discipline.json` with `<!-- docs-ref-ignore -->`) and note Rust inline `#[cfg(test)]` modules + `cd <dir> && npm test` caveat.
   - `tests/tdd-gate.test.js`: unit + CLI (`pre`/`post` stdin/stdout) tests covering all classification rules (`contest.php`, `scripts/test_runner.js`, `src/config/auth.ts`, `tests/fixtures/fake.test.js`, `tests/conftest.py`, `tests/helpers/setup.js`, `src/helpers/format.test.js`, `src/helpers/format_test.go`, `src/types.d.ts`, `src/Button.stories.tsx`, `.eslintrc.js`, `.lintstagedrc.json`, out-of-repo `/tmp/repro.py`), `MultiEdit` cross-repo & per-edit no-op checks, `NotebookEdit` delete/empty rejection, parent-dir `cwd`, `Bash` repo resolution (`cd repo-B && npm test`, `npm --prefix=repo-B test`, `cd /tmp && pytest` NOT unlocking `repo-A`), `resolveGitToplevelFast` + `!outsideAnyRepo`, macOS `/tmp` realpath, quote-aware `isTestCommand` (`true || npm test`, `false && npm test; true`, `false && npm test || true`, `cd /bad && npm test || true`, `cd pkg && npm test`, `node server.js --test`, `node --eval="1" --test`, `node -r dotenv/config --test`, `.venv/bin/pytest`, `npx playwright install` vs `npx playwright test`, `npm run test:lint`, `--collect-only`, `126`/`127`, `<<- 'EOF'`), `isInterrupted` before `PostToolUseFailure`, camelCase `hookEventName`/`toolResponse`/`new_str`, `options.env` overrides (`admin-overrides.json`, `applyPersonOverrides`), `THUMBGATE_HOTFIX_BYPASS=1` (allowing source edit while still blocking tamper), case-insensitive macOS tamper guard (`[GATE:self-protect-tdd-gate]`), invalid `windowMinutes` fallback, `withJsonStore` locked writes + lock-safe GC preserving long-TTL entries and corrupt JSON, and fail-open behavior.
   - `tests/metaclaw-features.test.js`: assert `'tdd-gate'` in `BUILTIN_PACKS`, `matchSkillPacks('tdd')` matching `'tdd-gate'`, negative checks proving `'run unit test'`, `'fix gate'`, and `'green deploy'` do NOT match `'tdd-gate'`, and `installSkillPackRules('tdd-gate')`.
   - `.changeset/tg-13-tdd-gate-rule-pack.md`: patch changeset.

## Alternatives Considered

### Alternative A: Standalone discipline gate (`scripts/tdd-gate.js`) vs. modifying `scripts/gates-engine.js`, `hooks/hooks.json`, and `auto-wire-hooks.js`

*   **Pros of standalone `scripts/tdd-gate.js`**: Opt-in without adding startup cost to `observe-tool-result` across all sessions, avoids cross-harness deadlocks on single-sided harnesses (Cursor `--shell-only`, MCP `gate_check`, Gemini, Forge), keeps npm bundle file counts at baseline, and matches `docs/guides/anti-babysitting-gates.md` (`three-strikes-gate.js`).
*   **Cons**: Requires explicit hook wiring in user/project `settings.json` (documented in `docs/guides/anti-babysitting-gates.md`), rather than running inside `thumbgate gate-check`.
*   **Decision**: Follow the `three-strikes-gate.js` standalone discipline-gate architecture (`TG-18`) paired with `'tdd-gate'` in `BUILTIN_PACKS` (`scripts/skill-packs.js`).

### Alternative B: Per-session locked ledger files (`tdd-<hash16>.json`) vs. single shared JSON ledger

*   **Pros of per-session-and-project ledger files**: Eliminates cross-session lock contention completely while `withJsonStore` + bounded retry protects parallel tool calls within the same session and lock-safe GC cleans expired files using each file's own `expiresAt`.
*   **Cons of single shared file**: Parallel calls from independent sessions compete on one lock.
*   **Decision**: Use per-session-and-project ledger files protected by `withJsonStore` and lock-safe GC.

## Risks & Mitigations

*   **Risk — Tampering with config, ledger, or override files**: An agent could `Write` `{"enabled":false}` (or `.thumbgate/TDD-GATE.json` on macOS) or mint an override. **Mitigation**: When `tdd-gate` is active (or target is a ledger/override store), `evaluatePre` emits `[GATE:self-protect-tdd-gate]` (non-overridable, ignoring `THUMBGATE_HOTFIX_BYPASS=1`, case-insensitive on `darwin`/`win32`) to deny edits to `.thumbgate/tdd-gate.json`, `config/pr-discipline.json`, `<ledgerDir>/tdd-*.json(.lock/*)`, and override stores across both `THUMBGATE_FEEDBACK_DIR` and `dashboard.stateDir(env)`. Known limit: standalone hooks do not inspect `Bash` shell redirections (`cat > ...`, `rm ...`).
*   **Risk — Dashboard `allow-once` grant scope**: In `scripts/admin-override.js`, `callOf()` hashes `file_path` for `Edit`/`Write`, so a dashboard "Allow once" grant authorizes edits to that `file_path` for 10 minutes (and falls back to `JSON.stringify(toolInput)` for `MultiEdit` unless normalized). **Mitigation**: Documented here; `npx thumbgate unblock tdd-gate` and dashboard rule-disable remain unaffected.
*   **Risk — Quoted/OR/semicolon commands or aborted runs falsely unlocking**: `true || npm test`, `false && npm test; true`, `false && npm test || true`, `cd /bad && npm test || true`, `node server.js --test`, `node --eval="1" --test`, `npx playwright install`, exit `126`/`127`, or user-interrupted runs could unlock source edits. **Mitigation**: Single-pass quote/heredoc lexer, statement-level `||`/`&&` validation, strict `node` flag-only `--test` matching, `playwright test` specificity, first-statement check on failure, `126`/`127` exclusion, and `isInterrupted` before `PostToolUseFailure`.
*   **Risk — Anonymous cross-run sharing when `session_id` is omitted**: Harnesses omitting `session_id` fall back to `anon-${sha256(projectKey).slice(0, 10)}` for up to `windowMinutes` (120m). **Mitigation**: Explicit trade-off documented here; any harness supplying `session_id` / `conversation_id` is strictly isolated per session.
*   **Risk — Packaging disconnect between `BUILTIN_PACKS` and standalone hook script**: `scripts/skill-packs.js` ships in npm (`installSkillPackRules` registers advisory rules), while `scripts/tdd-gate.js` is a repo discipline gate like `scripts/three-strikes-gate.js`. **Mitigation**: Stated explicitly in `BUILTIN_PACKS['tdd-gate'].description` and `docs/guides/anti-babysitting-gates.md`.
*   **Risk — Unbounded ledger file accumulation or corrupt JSON wedging edits**: **Mitigation**: Lock-safe GC (under `candidate + '.lock'` checking the entry's own `expiresAt` with `>= 1440m` / `2x` window margin, leaving corrupt files untouched) and fail-open (`{}`) on unexpected I/O, lock, or parse errors.

## Non-Functional Requirements

*   **Latency**: `tdd-gate` reads one bounded JSON file (`tdd-<hash16>.json`, capped at 10 recent entries per array) synchronously (<2ms), using `outsideAnyRepo(cwd)` to skip `git` subprocess spawns outside repos.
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
