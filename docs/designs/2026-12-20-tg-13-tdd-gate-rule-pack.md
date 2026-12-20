# TG-13: TDD Gate as Built-in Rule Pack

*   **Author:** Antigravity (CTO session `antigravity-tg-13`)
*   **Status:** Proposed (Narrowed design matching `scripts/three-strikes-gate.js` + `scripts/skill-packs.js`)
*   **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

Agents routinely jump straight to editing production source code without writing or running a test first, producing untested changes and guess-fix loops. ThumbGate already ships built-in rule packs in `scripts/skill-packs.js` (`BUILTIN_PACKS`) and opt-in pre-action discipline gates in `scripts/` documented in `docs/guides/anti-babysitting-gates.md` (such as `scripts/three-strikes-gate.js` and `scripts/reply-discipline-gates.js`). This design adds `tdd-gate` as a built-in rule pack in `scripts/skill-packs.js` paired with a standalone, opt-in hook gate `scripts/tdd-gate.js` (`PreToolUse` + `PostToolUse` / `PostToolUseFailure`) that blocks file-edit tool calls targeting production source files inside a git repository until the current project session has recorded at least one test-file write/edit or test-command run within `windowMinutes` (default `120`, Red before Green).

## The Problem

1. ThumbGate's `BUILTIN_PACKS` (`stripe-integration`, `railway-deploy`, `database-migration`, `database-agent-safety`) provide advisory domain rules, with no built-in rule pack or enforcing hook gate for Test-Driven Development ("no production edit without a test written or run first").
2. Turning on an always-on edit block across all sessions would break non-TDD workflows and existing tests; `tdd-gate` must be opt-in (following the `anti-babysitting-gates.md` pattern), tamper-resistant for its own config/ledger/override files, lock-safe under concurrent tool calls, isolated per project and session, and fail-open on unexpected errors.

## Goals

*   Register `'tdd-gate'` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) with clean non-overlapping triggers so `listSkillPacks()`, `getSkillPack('tdd-gate')`, `matchSkillPacks()`, `installSkillPackRules('tdd-gate')`, and RAG evals expose the TDD rule pack with zero npm bundle file-count growth, while clearly noting that `installSkillPackRules('tdd-gate')` installs advisory rules and `scripts/tdd-gate.js` performs `PreToolUse` enforcement.
*   Implement `scripts/tdd-gate.js` (`node scripts/tdd-gate.js pre` and `node scripts/tdd-gate.js post`) as a standalone opt-in `PreToolUse` / `PostToolUse` / `PostToolUseFailure` hook gate modeled on `scripts/three-strikes-gate.js`.
*   Resolve the git repository root per target path (so parent-dir cloud threads and cross-repo absolute edits are handled accurately) and block `Edit`, `Write`, `MultiEdit`, `NotebookEdit` (and canonicalized aliases) targeting in-repo production source files when `tdd-gate` is enabled and that repository session has no fresh test write (`testsWritten`) or test run (`testsRun`) within `windowMinutes` (default `120`).
*   Record test proofs in bounded per-session-and-project ledger files (`<ledgerDir>/tdd-<hash16>.json`) protected by `withFileLedgerLock` (`scripts/file-ledger-lock.js`) and nonce-based atomic writes, with lock-safe opportunistic GC of expired session files.
*   Document `tdd-gate` and its separate opt-in flags/hook configuration in `docs/guides/anti-babysitting-gates.md`, and support `mode: "warn"`, `THUMBGATE_HOTFIX_BYPASS=1`, `npx thumbgate unblock tdd-gate` (`admin-overrides.json`), and dashboard rule disable (`override-disabled-rules.json` via `adminOverride.dashboard.stateDir(env)`).

## Non-Goals

*   Modifying `scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `hooks/hooks.json`, `scripts/auto-wire-hooks.js`, `scripts/contextfs.js`, `scripts/admin-override.js`, `bin/cli.js`, or `package.json` — kept out of scope so existing default hook pipelines, single-sided harnesses (Cursor/MCP/Gemini/Forge), and npm bundle-size ratchets remain untouched.
*   Supporting per-call dashboard `allow-once` (`override-allow-once.json`) in standalone `tdd-gate.js` — `admin-override.js`'s `callOf`/`recordRecentBlock` are private to `gate-check` / `hook-pre-tool-use.js`; standalone `tdd-gate.js` supports `npx thumbgate unblock tdd-gate`, dashboard `override-disabled-rules.json`, `THUMBGATE_HOTFIX_BYPASS=1`, and `mode: "warn"`.
*   Parsing `Bash` commands for inline shell file writes (`cat > src/app.js` or `rm tdd-*.json`) — documented as a known standalone-hook boundary.
*   Enforcing `tdd-gate` on out-of-repo scratch files (outside any git repo), or AST/coverage attribution verifying that a test asserts on the exact edited function.

## Critical User Journeys (CUJs)

### CUJ 1: Source edit blocked before test, allowed after Red test write or run

*   **Given**: `tdd-gate` is enabled (`THUMBGATE_TDD_GATE=1`, `<root>/.thumbgate/tdd-gate.json` `{"enabled": true}`, or `(cfg.enabled === true || THUMBGATE_PR_DISCIPLINE=1) && tddGate.enabled === true` in `<root>/config/pr-discipline.json`) and wired via `scripts/tdd-gate.js pre|post`, with no prior test activity in the session for that repo.
*   **When**: The agent invokes `Edit` / `Write` / `MultiEdit` / `NotebookEdit` (or a canonical alias like `write_file` / `edit_file`) on `scripts/feature.js` (or by absolute path `/workspace/repo-B/src/app.js`).
*   **Then**: `scripts/tdd-gate.js pre` denies the call with `[GATE:tdd-gate] ...`. After the agent writes a non-empty `tests/feature.test.js` (and non-no-op `Edit` where `old_string !== new_string`, recording `testsWritten` on `PostToolUse`) or runs `node --test tests/feature.test.js` (including a failing Red run via `PostToolUseFailure` or non-zero `PostToolUse` exit code, excluding `126`/`127` and interrupted runs, recording `testsRun`), a subsequent edit to `scripts/feature.js` is allowed.

### CUJ 2: Docs, root configs, test helpers, and test files remain unblocked (while fixtures do not unlock source edits)

*   **Given**: `tdd-gate` is enabled with no prior test activity.
*   **When**: The agent edits `README.md`, `vitest.config.ts`, `.eslintrc.js`, `.lintstagedrc.json`, `src/types.d.ts`, `config/gates/default.json`, `.changeset/foo.md`, `tests/helpers/setup.js`, `src/helpers/format.test.js`, or `tests/feature.test.js`.
*   **Then**: `pre` allows all of them immediately. Note that `src/config/auth.ts` and `src/build/compiler.ts` ARE treated as production source (only repo-root `config/`, `docs/`, `build/`, `dist/` are exempt). Real test files inside the repo (`tests/feature.test.js`, `src/helpers/format.test.js`) record `testsWritten` on successful `PostToolUse`, whereas `tests/fixtures/fake.test.js`, `tests/__mocks__/db.test.js`, empty `Write` payloads, no-op `Edit`s (`old_string === new_string`), and files outside any git repo do NOT record `testsWritten`.

### CUJ 3: Escape hatches, non-overridable tamper guard, and fail-open behavior

*   **Given**: `tdd-gate` is enabled and blocking a production source edit.
*   **When**: The operator runs `npx thumbgate unblock tdd-gate --reason "hotfix"`, disables `tdd-gate` in the dashboard (`override-disabled-rules.json`), sets `THUMBGATE_HOTFIX_BYPASS=1`, sets `THUMBGATE_TDD_GATE=0`, or configures `mode: "warn"`; conversely, if an agent tries to edit `.thumbgate/tdd-gate.json`, `config/pr-discipline.json`, `<ledgerDir>/tdd-*.json(.lock/*)`, or `admin-overrides.json` / `override-disabled-rules.json` / `override-allow-once.json`.
*   **Then**: Operator overrides/hotfix/warn allow the source edit (emitting `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }` with **no** `permissionDecision` field); agent edits to protected config/ledger/override files are denied unconditionally with `[GATE:self-protect-tdd-gate]` (matching `SELF_PROTECT_PREFIXES` and `neverOverridable` in `admin-override.js` and never bypassed by `tdd-gate` overrides); and unexpected ledger I/O errors fail open (`{}`).

## Plan (Technical Architecture)

```text
  PreToolUse (Edit | Write | MultiEdit | NotebookEdit)
       │
       ▼
  scripts/tdd-gate.js pre
       │
       ├── !config.enabled OR THUMBGATE_HOTFIX_BYPASS=1 ──► allow ({})
       ├── targets protected config/ledger/lock/override files ──► deny ([GATE:self-protect-tdd-gate])
       ├── targetPaths contains 0 in-repo production source files ──► allow ({})
       ├── per-session-and-target-repo ledger <ledgerDir>/tdd-<hash16>.json has fresh testsWritten or testsRun ──► allow ({})
       └── otherwise ──►
               mode=='warn' or env-aware admin-override / dashboard-disable active ──► { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }
               otherwise ──► { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '[GATE:tdd-gate] ...' } }

  PostToolUse (Edit | Write | MultiEdit | NotebookEdit | Bash) / PostToolUseFailure (Bash)
       │
       ▼
  scripts/tdd-gate.js post
       │
       ├── !config.enabled OR isInterrupted(payload) ──► return {} (zero ledger I/O)
       ├── hookEventName !== 'PostToolUseFailure' && !failed(payload) && Edit-like && nonNoopWrite && isTestFile(path, targetRepoRoot) ──► locked append testsWritten
       └── Bash && isTestCommand(cmd, { isFailure, exitCode }) ──► locked append testsRun
```

### Detailed Implementation Plan

1. **Add `'tdd-gate'` to `BUILTIN_PACKS` in `scripts/skill-packs.js`**:
   - Add `'tdd-gate'` entry with:
     - `name`: `'tdd-gate'`
     - `description`: `'TDD gate: require a test write or test run before editing production source files (Red before Green). Installs advisory rules via contextfs; pair with scripts/tdd-gate.js in a ThumbGate checkout for PreToolUse enforcement.'`
     - `triggers`: `['tdd', 'red-green', 'tdd-gate', 'red-before-green']` (clean domain tokens with zero generic stop-words like `'test'`, `'write'`, `'edit'`, `'unit'`, or `'pre'` so unrelated queries never false-match).
     - `rules`: 4 NEVER/ALWAYS TDD rules (`Red before Green`, `write a failing test or run the relevant test suite first`, `re-run tests after editing production source`, `never bypass by deleting/skipping failing tests`).
     - `packTemplate`: `{ namespaces: ['memoryError', 'memoryLearning', 'rules'], maxItems: 8, maxChars: 6000, queryPrefix: 'tdd red-green tdd-gate red-before-green' }`.

2. **Create `scripts/tdd-gate.js`** (modeled on `scripts/three-strikes-gate.js`):
   - **Payload Normalization**:
     - Normalize `toolName = payload.tool_name || payload.toolName || ''`, `toolInput = payload.tool_input || payload.toolInput || {}`, `hookEventName = payload.hook_event_name || payload.hookEventName || ''`, `toolResponse = payload.tool_response || payload.toolResponse || null`, and run `canonicalizeToolCall(toolName, toolInput)` (`scripts/harness-tool-names.js`).
   - **Unified `cwd` & Per-Target `repoRoot` Resolution (`resolveRepoRootForDir`, `existingRealPath`)**:
     - `rawCwd = options.projectDir || options.cwd || payload.cwd || (Array.isArray(payload.workspace_roots) && payload.workspace_roots[0]) || env.CLAUDE_PROJECT_DIR || process.cwd()`.
     - Self-contained `existingRealPath(candidate)`: walks missing segments up to the deepest existing ancestor, calls `fs.realpathSync`, and appends remaining segments (fixing macOS `/tmp` vs `/private/tmp` and `/var` vs `/private/var` symlinks; falls back safely to `path.resolve(candidate)` on errors).
     - `cwd = existingRealPath(rawCwd)`.
     - `resolveRepoRootForDir(dir)`: if `!outsideAnyRepo(dir)` (`scripts/project-identity.js`), checks `resolveGitToplevelFast(dir)` and falls back when `null` (worktrees/custom git config) to `execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim()`; returns `existingRealPath(toplevel)` when inside a git repo, or `null` when outside any repo.
     - Anchor relative `filePath` to `cwd` (`path.resolve(cwd, filePath)`), normalize with `existingRealPath`, and compute `targetRepoRoot = resolveRepoRootForDir(path.dirname(realTarget))` for edit tools (falling back for `Bash`/config lookup to `resolveRepoRootForDir(cwd) || (env.CLAUDE_PROJECT_DIR ? resolveRepoRootForDir(existingRealPath(env.CLAUDE_PROJECT_DIR)) : null) || cwd`).
   - **Config Precedence & Merging (`loadConfig(payload, options)`)**:
     - `DEFAULTS = { windowMinutes: 120, mode: 'block' }`.
     - Explicit candidate roots ordered `[options.projectDir, targetRepoRoot, cwd, env.CLAUDE_PROJECT_DIR (only if outside any repo or no cwd)]` (deduplicated; never falls back to `process.cwd()` when `payload.cwd` or `options.cwd` is supplied).
     - Read Tier 3 (`<root>/config/pr-discipline.json`) across candidate roots (first matching file wins per tier) and Tier 2 (`<root>/.thumbgate/tdd-gate.json`) across candidate roots (first matching file wins per tier).
     - Precedence for `enabled` (highest to lowest):
       1. `env.THUMBGATE_TDD_GATE`: `'0'|'false'|'off'` forces `enabled: false`; `'1'|'true'|'on'` forces `enabled: true`.
       2. First `<root>/.thumbgate/tdd-gate.json` with `typeof localCfg.enabled === 'boolean'`.
       3. First `<root>/config/pr-discipline.json` where `(cfg.enabled === true || env.THUMBGATE_PR_DISCIPLINE === '1') && tddGate.enabled === true`.
       4. Otherwise `enabled: false`.
     - Field merge order for `windowMinutes` and `mode`: `DEFAULTS` -> Tier 3 (`tddGate`) -> Tier 2 (`.thumbgate/tdd-gate.json`) -> `env.THUMBGATE_TDD_MODE` (`'warn'|'block'`). Validate `Number.isFinite(Number(v)) && Number(v) > 0` for `windowMinutes` (else `120`) and `'warn'|'block'` for `mode` (else `'block'`).
   - **Session & Project Keying (`sessionLedgerId(payload, targetRepoRoot, options)`)**:
     - `projectKey = resolveLocalProject(targetRepoRoot || cwd).projectKey` (`scripts/project-identity.js`).
     - Explicit `sessionKey`: `payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || (payload.session && payload.session.id) || env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CODEX_SESSION_ID || env.CURSOR_SESSION_ID || env.CURSOR_TRACE_ID || env.THUMBGATE_SESSION_ID`.
     - Read-only fallback when absent: `anon-${sha256(projectKey).slice(0, 10)}` (expires via `windowMinutes`; documented trade-off in Risks).
     - Ledger file: `path.join(realLedgerDir, 'tdd-' + sha256(`${projectKey}::${sessionKey}`).slice(0, 16) + '.json')`, where `realLedgerDir = existingRealPath(env.THUMBGATE_TDD_LEDGER_DIR || env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || os.homedir(), '.thumbgate', 'pr-discipline'))`.
   - **Target Extraction & Non-Overridable Tamper Guard**:
     - `extractTargetPaths(toolName, toolInput)`: for `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, extracts `file_path`, `notebook_path || notebookPath`, and `edits[].file_path || edits[].path || edits[].filePath || edits[].target_file` (deduplicated).
     - `isProtectedTddPath(filePath, { cwd, projectDir, targetRepoRoot, realLedgerDir, env })`: resolves `realTarget = existingRealPath(path.resolve(cwd, filePath))`, `realFeedbackDir = existingRealPath(env.THUMBGATE_FEEDBACK_DIR || path.join(env.HOME || os.homedir(), '.thumbgate'))`, and `realDashboardDir = existingRealPath(adminOverride.dashboard.stateDir(env))`. Returns `true` if `realTarget` matches:
       - `<root>/.thumbgate/tdd-gate.json` or `<root>/config/pr-discipline.json` for any root in `[projectDir, targetRepoRoot, cwd]`
       - `<realLedgerDir>/tdd-*.json` or any descendant inside `<realLedgerDir>/tdd-*.json.lock/`
       - `admin-overrides.json`, `override-disabled-rules.json`, or `override-allow-once.json` inside either `realFeedbackDir` or `realDashboardDir`.
     - Denied unconditionally with `[GATE:self-protect-tdd-gate]`.
   - **Path Classification (`isTestFile`, `isSourceFile`)**:
     - Compute `relPath` relative to `targetRepoRoot` (POSIX `/`); if `!targetRepoRoot` or `relPath === '' || relPath.startsWith('..') || path.isAbsolute(relPath)`, both `isTestFile` and `isSourceFile` return `false`.
     - `isTestFile(filePath, targetRepoRoot)`: requires `inRepo`, NOT inside `/(?:^|\/)(?:fixtures?|__fixtures__|__mocks__|mocks?|test-utils?|helpers?)(?:\/|$)/i`, and a recognized code/notebook extension (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.ipynb`, case-insensitive). Matches explicitly test-named files (`/\.(?:test|spec|e2e|integration)\.[a-z0-9]+$/i`, `/_test\.[a-z0-9]+$/i`, `/(?:^|\/)test_[^/]+\.py$/i`, or **case-sensitive** `/(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|swift|php)$/`), OR any code file under a test root (`/(?:^|\/)(?:tests?|__tests__|specs?|e2e)(?:\/|$)/i`). (Wait: `src/helpers/format.test.js` has `helpers/` — so apply the `fixtures?|__fixtures__|__mocks__|mocks?` block unconditionally to all paths including `tests/fixtures/fake.test.js`, while allowing `helpers/`/`test-utils/` only when explicitly named `*.test.*`/`*.spec.*`!)
     - `isSourceFile(filePath, targetRepoRoot)`: returns `false` if `!inRepo`, `isTestFile`, `\.d\.ts$` (TypeScript declarations), dot-configs (`/(?:^|\/)\.(?:eslintrc|prettierrc|babelrc|stylelintrc|lintstagedrc|commitlintrc)(?:\.[a-z0-9]+)?$/i`), repo-root exempt directories (`^(?:docs|\.changeset|\.github|\.claude|\.cursor|\.agents|config|node_modules|dist|build|coverage|vendor|proof|evals|migrations)(?:\/|$)/i`), nested test/mock/fixture/node_modules/vendor dirs (`/(?:^|\/)(?:tests?|__tests__|specs?|e2e|__mocks__|fixtures?|__fixtures__|test-utils?|mocks?|node_modules|vendor)(?:\/|$)/i`), or config filenames (`/(?:^|\/)[^/]+\.config\.(?:js|mjs|cjs|ts|mts|cts)$/i`, `/(?:^|\/)(?:jest|vitest)\.setup\.[a-z0-9]+$/i`). Returns `true` for recognized source extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.sh`, `.ipynb`, case-insensitive).
   - **Quote-Aware Test Command Detection (`isTestCommand(command, { isFailure, exitCode })`)**:
     - If `isFailure && (exitCode === 126 || exitCode === 127)` ("not executable" / "command not found"), return `false`.
     - Exact pipeline order:
       1. Strip heredocs outside quotes: match `<<(-?)\s*(['"]?)(\w+)\2` and consume lines until a full line matches `^\t*\3$` (when `-`) or `^\3$` (when no `-`).
       2. Scan character-by-character respecting `'...'`, `"..."`, and `\` escapes to split segments on `&&`, `||`, `;`, `|`, `&`, `\n` outside quotes, tracking the operator preceding each segment.
       3. On `isFailure === false`: if any `||` appears in the command, ignore segments preceded by `||` AND ignore earlier `&&` chains preceding `||` unless the very first segment before `&&`/`||` is itself a test command (blocking `false && npm test || true`, while allowing `npm test || true`).
       4. On `isFailure === true`: inspect **only the very first segment** (never skipping past `cd` or probes like `false` / `test -f`; only stripping leading `VAR=val`, `env`, and `timeout (?:-s\s+\S+\s+)?\S+` prefixes).
       5. For each candidate segment: strip leading `VAR=val`, `env`, `timeout` prefixes, unwrap `(?:\/[\w./-]+\/)?(?:sh|bash|zsh)\s+-(?:[a-z]*c)\s+(['"]...)` recursively, and match test runners (`npm (?:(?:--prefix\s+\S+|--silent)\s+)*(?:test|t|run\s+test\S*)`, `pnpm (?:--filter\s+\S+\s+)?(?:(?:exec|run)\s+)?(?:test\S*|vitest|jest|mocha)`, `yarn (?:workspace\s+\S+\s+)?(?:run\s+)?(?:test\S*|vitest|jest|mocha)`, `npx (?:-y\s+)?(?:jest|vitest|mocha|ava|playwright|tsx\s+--test)`, `node (?:-+(?:[\w-]+(?:=\S+)?)\s+)*--test\b`, `bun test`, `deno test`, `pytest`, `uv run pytest`, `python[3]? -m (?:pytest|unittest)`, `go test`, `cargo (?:nextest\s+run|test)`, `bundle exec rspec`, `rspec`, `rake test`, `mvn test`, `gradle test`, `./gradlew test`, `dotnet test`, `phpunit`, `mix test`, `swift test`, `ctest`, `make test`, `./node_modules/.bin/(?:jest|vitest|mocha)`), excluding `--help`, `--version`, `-V`, `--list`, `--listTests`, `--collect-only`, `--no-run` probes.
   - **Env-Aware Override Check (`isTddOverrideActive(options)`)**:
     - Checks unexpired `'tdd-gate'` in `path.join(env.THUMBGATE_FEEDBACK_DIR || path.join(env.HOME || os.homedir(), '.thumbgate'), 'admin-overrides.json')` AND unexpired `'tdd-gate'` in `path.join(adminOverride.dashboard.stateDir(env), 'override-disabled-rules.json')`.
   - **Bounded Ledger Schema, Non-Noop Write Check, Interrupt-First `failed(payload)`, and Locked GC**:
     - Ledger JSON schema: `{ version: 1, projectKey, sessionKey, lastTestActivityAt, testsWritten: [/* max 10 { path, at } */], testsRun: [/* max 10 { command, failed, at } */] }`.
     - `isInterrupted(payload)`: `payload.is_interrupt === true || toolResponse?.interrupted === true`, checked **before** `PostToolUseFailure`.
     - `failed(payload)`: checks `hookEventName === 'PostToolUseFailure'`, non-empty `payload.error`, `toolResponse.is_error === true`, `toolResponse.isError === true`, `toolResponse.success === false`, `toolResponse.ok === false`, or numeric `exit_code`/`exitCode`/`returnCode`/`code !== 0`.
     - `isNonEmptyTestEdit(toolName, toolInput)`: for `Write`, rejects whitespace-only `content ?? file_text ?? text`; for `Edit`, rejects `old_string !== undefined && new_string !== undefined && old_string === new_string`; for `MultiEdit`, requires at least one entry in `edits` with `old_string !== new_string`.
     - `recordResult(payload, options)`: returns `null` immediately if `!cfg.enabled` or `isInterrupted(payload)`. For edit tools: rejects `PostToolUseFailure`, `failed(payload)`, and `!isNonEmptyTestEdit`, and records `testsWritten` for each path passing `isTestFile(p, targetRepoRoot)`. For `Bash`: records `testsRun` when `isTestCommand(cmd, { isFailure, exitCode })` is true.
     - Ledger writes wrap `withFileLedgerLock(`${file}.lock`, ..., { waitForWriter: true })` in a bounded outer retry loop (up to 400ms total wait via `Atomics.wait` on `THUMBGATE_LEDGER_BUSY` before failing open), write `${file}.${crypto.randomUUID()}.tmp` with `{ flag: 'wx', mode: 0o600 }`, call `fs.renameSync` atomically, and unlink temp files in `finally`.
     - **Lock-safe GC**: Opportunistically scans up to 20 other `tdd-*.json` files in `realLedgerDir`, skips any file whose `.lock` dir exists, acquires `withFileLedgerLock(candidate + '.lock', ..., { waitForWriter: false })` (skipping on busy), and unlinks only if re-read `lastTestActivityAt` inside the lock is older than `Math.max(windowMinutes * 2, 1440)` minutes.
   - **CLI Output (`main(mode, options)`)**:
     - `deny` -> `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.reason } }`
     - `warn` (from `mode: 'warn'` or active override) -> `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: r.reason } }` (no `permissionDecision` field).
     - `allow` / `post` -> `{}`.

3. **Docs, Tests, and Changeset**:
   - `docs/guides/anti-babysitting-gates.md`: add `TDD gate (Red before Green)` row and hook wiring snippet alongside `scripts/three-strikes-gate.js`; update "Turn it on" to distinguish `tdd-gate`'s explicit opt-in (`THUMBGATE_TDD_GATE=1`, `.thumbgate/tdd-gate.json`, or `tddGate.enabled: true` in `config/pr-discipline.json` with `<!-- docs-ref-ignore -->`) and note Rust inline `#[cfg(test)]` modules + `cd <dir> && npm test` caveat (`npm --prefix <dir> test`).
   - `tests/tdd-gate.test.js`: unit + CLI (`pre`/`post` stdin/stdout) tests covering all classification rules (`contest.php`, `scripts/test_runner.js`, `src/config/auth.ts`, `tests/fixtures/fake.test.js`, `tests/helpers/setup.js`, `src/helpers/format.test.js`, `src/types.d.ts`, `.eslintrc.js`, out-of-repo `/tmp/repro.py`), cross-repo absolute path edits (`repo-A` vs `repo-B`), parent-dir `cwd`, `resolveGitToplevelFast` + `!outsideAnyRepo`, macOS `/tmp` realpath, quote-aware `isTestCommand` (`true || npm test`, `false && npm test || true`, `node server.js --test`, `false && npm test`, `cd bad && npm test`, `eslint && npm test`, `git commit -m 'fix; npm test'`, `126`/`127`, `<<- 'EOF'`, `pnpm vitest`), `isInterrupted` before `PostToolUseFailure`, empty `Write` / no-op `Edit` / `MultiEdit` `filePath`, camelCase `hookEventName`/`toolResponse`, `options.env` overrides (`admin-overrides.json`, `override-disabled-rules.json`), `THUMBGATE_HOTFIX_BYPASS=1`, non-overridable tamper guard (`[GATE:self-protect-tdd-gate]`), invalid `windowMinutes` fallback, locked writes + lock-safe GC, and fail-open behavior.
   - `tests/metaclaw-features.test.js`: assert `'tdd-gate'` in `BUILTIN_PACKS`, `matchSkillPacks('tdd red-green')`, and `installSkillPackRules('tdd-gate')`.
   - `.changeset/tg-13-tdd-gate-rule-pack.md`: patch changeset.

## Alternatives Considered

### Alternative A: Standalone discipline gate (`scripts/tdd-gate.js`) vs. modifying `scripts/gates-engine.js`, `hooks/hooks.json`, and `auto-wire-hooks.js`

*   **Pros of standalone `scripts/tdd-gate.js`**: Opt-in without adding startup cost to `observe-tool-result` across all sessions, avoids cross-harness deadlocks on single-sided harnesses (Cursor `--shell-only`, MCP `gate_check`, Gemini, Forge), keeps npm bundle file counts at baseline, and matches `docs/guides/anti-babysitting-gates.md` (`three-strikes-gate.js`).
*   **Cons**: Requires explicit hook wiring in user/project `settings.json` (documented in `docs/guides/anti-babysitting-gates.md`), rather than running inside `thumbgate gate-check`.
*   **Decision**: Follow the `three-strikes-gate.js` standalone discipline-gate architecture (`TG-18`) paired with `'tdd-gate'` in `BUILTIN_PACKS` (`scripts/skill-packs.js`).

### Alternative B: Per-session locked ledger files (`tdd-<hash16>.json`) vs. single shared JSON ledger

*   **Pros of per-session-and-project ledger files**: Eliminates cross-session lock contention completely while `withFileLedgerLock` + bounded retry protects parallel tool calls within the same session and lock-safe GC cleans expired files.
*   **Cons of single shared file**: Parallel calls from independent sessions compete on one lock.
*   **Decision**: Use per-session-and-project ledger files protected by `withFileLedgerLock` and lock-safe GC.

## Risks & Mitigations

*   **Risk — Tampering with config, ledger, or override files**: An agent could `Write` `{"enabled":false}` or mint an override. **Mitigation**: `evaluatePre` emits `[GATE:self-protect-tdd-gate]` (non-overridable) to deny edits to `.thumbgate/tdd-gate.json`, `config/pr-discipline.json`, `<ledgerDir>/tdd-*.json(.lock/*)`, and override stores across both `THUMBGATE_FEEDBACK_DIR` and `dashboard.stateDir(env)`. Known limit: standalone hooks do not inspect `Bash` shell redirections (`cat > ...`, `rm ...`).
*   **Risk — Quoted/OR commands or aborted runs falsely unlocking**: `true || npm test`, `false && npm test || true`, `node server.js --test`, `eslint && npm test`, exit `126`/`127`, or user-interrupted runs could unlock source edits. **Mitigation**: Quote-aware segmentation, `||` guard, strict `node` flag-only `--test` matching, first-segment check on failure, `126`/`127` exclusion, and `isInterrupted` before `PostToolUseFailure`.
*   **Risk — Anonymous cross-run sharing when `session_id` is omitted**: Harnesses omitting `session_id` fall back to `anon-${sha256(projectKey).slice(0, 10)}` for up to `windowMinutes` (120m). **Mitigation**: Explicit trade-off documented here; any harness supplying `session_id` / `conversation_id` is strictly isolated per session.
*   **Risk — Packaging disconnect between `BUILTIN_PACKS` and standalone hook script**: `scripts/skill-packs.js` ships in npm (`installSkillPackRules` registers advisory rules), while `scripts/tdd-gate.js` is a repo discipline gate like `scripts/three-strikes-gate.js`. **Mitigation**: Stated explicitly in `BUILTIN_PACKS['tdd-gate'].description` and `docs/guides/anti-babysitting-gates.md`.
*   **Risk — Unbounded ledger file accumulation or corrupt JSON wedging edits**: **Mitigation**: Lock-safe GC (under `candidate + '.lock'` with `>= 1440m` / `2x` window margin) and fail-open (`{}`) on unexpected I/O, lock, or parse errors.

## Non-Functional Requirements

*   **Latency**: `tdd-gate` reads one bounded JSON file (`tdd-<hash16>.json`, capped at 10 recent entries per array) synchronously (<2ms), using `outsideAnyRepo(cwd)` to skip `git` subprocess spawns outside repos.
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
