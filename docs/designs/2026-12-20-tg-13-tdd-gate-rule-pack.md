# TG-13: TDD Gate as Built-in Rule Pack

*   **Author:** Antigravity (CTO session `antigravity-tg-13`)
*   **Status:** Proposed (Round 2 — addresses all Round-1 comprehension and adversarial findings)
*   **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

Agents routinely jump straight to editing production code without writing or running a test first, producing untested changes and guess-fix loops. ThumbGate already ships built-in skill packs (`scripts/skill-packs.js`, `config/skill-packs/`) and PreToolUse/PostToolUse hook enforcement (`scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `bin/cli.js` `observe-tool-result`). This design adds `tdd-gate` as a built-in, opt-in rule pack and deterministic PreToolUse/PostToolUse gate that blocks file-edit tool calls targeting production source files until the current project session has recorded at least one test-file write/edit or test-command run within `windowMinutes` (default `120`, Red before Green).

## Glossary of Repo Mechanisms Referenced

*   **`contextfs` (`scripts/contextfs.js`)**: ThumbGate's local JSON knowledge store under `<feedbackDir>/` (resolved via `scripts/feedback-paths.js` `resolveFeedbackDir({ cwd, env })`, defaulting to `<repo>/.thumbgate/feedback` or `~/.thumbgate/projects/<project>/feedback`). `registerPreventionRules(markdown, metadata)` stores rule objects in `contextfs` under the `rules` namespace.
*   **L3 reference (`config/skill-packs/<pack>/references/*.md`)**: Progressive-disclosure reference markdown loaded on demand via `loadSkillResource(packName, resourceName)` so token budgets stay small at session start.
*   **Shared `PreToolUse` evaluation (`scripts/gates-engine.js` -> `runAsync` / `runAsyncCore`)**: The canonical gate evaluator called by `gate-check` (`scripts/gate-check-core.js`), Cursor (`scripts/cursor-shell-gate.js`), and MCP `gate_check` (`adapters/mcp/server-stdio.js`). When Claude Code runs `hook-pre-tool-use.js` paired with `gate-check` (`pairedWithGateCheck() === true`), `gate-check` owns full policy evaluation; when standalone (`!pairedWithGateCheck()`), `hook-pre-tool-use.js` enforces `settingsOnlyFloor` plus `tdd-gate`.
*   **Admin overrides (`scripts/admin-override.js`, `withPersonOverrides`, `overriddenByOwner`)**: Non-catastrophic gates (outside `DEFAULT_HARD_BLOCK_GATE_IDS`) can be lifted temporarily via `npx thumbgate unblock <gate> --reason "..."` or via `/override` (`allow-once`, `disable-rule`).

## The Problem

1. ThumbGate's `BUILTIN_PACKS` (`stripe-integration`, `railway-deploy`, `database-migration`, `database-agent-safety`) only inject advisory prevention rules into `contextfs` and have no CLI subcommand or active-pack runtime enforcement for TDD ("no production code without a test written or run first").
2. `hooks/hooks.json` and `scripts/auto-wire-hooks.js` restrict `OBSERVE_TOOL_MATCHER` (`PostToolUse` and Claude Code `PostToolUseFailure`) to `Bash|Shell|bash` and `teams.*`, so successful test-file edits (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, or harness aliases) are never observed, and `auto-wire-hooks.js` does not update `entry.matcher` on upgrades when the hook command string is unchanged.
3. Adding an always-on block to all sessions would break non-TDD workflows and existing tests; `tdd-gate` must be opt-in, lock-safe under concurrent tool calls, isolated per project and session, canonicalized across all agent harnesses, and overridable via `admin-override`.

## Goals

*   Register `tdd-gate` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) and commit `config/skill-packs/tdd-gate.json` plus L3 reference `config/skill-packs/tdd-gate/references/red-green-cycle.md`.
*   Plumb `{ cwd, env, feedbackDir }` into `installSkillPackRules`, add `deactivateSkillPack` / `isSkillPackActive` backed by `<feedbackDir>/active-skill-packs.json` (cleaning up `skillPack`-tagged `contextfs` rule entries on uninstall), and expose `thumbgate skill-pack list|install <name>|uninstall <name>|status [--json]` in `bin/cli.js`.
*   Track per-session, per-project test activity (`testsWritten` on non-failed `PostToolUse` test-file edits and `testsRun` on non-interrupted `Bash` test commands in `PostToolUse` or `PostToolUseFailure`) in a single shared `tdd-gate.json` ledger protected by `withFileLedgerLock` (`scripts/file-ledger-lock.js`).
*   Enforce `tdd-gate` inside `scripts/gates-engine.js` (`runAsyncCore`, post-canonicalization) and standalone `scripts/hook-pre-tool-use.js` (with `adminOverride.dashboard.applyPersonOverrides`), covering all canonicalized edit tools across Claude Code, Cursor, Codex, and MCP `gate_check`.
*   Upgrade existing `observe-tool-result` matchers in `scripts/auto-wire-hooks.js` whenever `entry.matcher !== hookDef.matcher`, and short-circuit `observeToolResult()` in `bin/cli.js` for edit tools so disabled sessions pay zero `gates-engine.js` startup cost.

## Non-Goals

*   Parsing `Bash` commands for inline shell file creation (`cat > src/app.js`) — avoided to prevent false blocks on shell diagnostics and test pipelines; file-edit tools (including all harness aliases canonicalized by `scripts/harness-tool-names.js`) are the enforced surface.
*   Validating whether a test asserts on the exact edited symbol or failed for the exact right reason (AST/coverage attribution is out of scope; any test write or test run within the window unlocks source edits).
*   Adding `tdd-gate` to `DEFAULT_HARD_BLOCK_GATE_IDS` or enabling it by default for sessions that have not activated the rule pack or config flag.
*   Adding `PostToolUseFailure` to `CODEX_HOOKS` (Codex hook config omits `PostToolUseFailure`; Codex test results arrive on `PostToolUse` with exit codes).

## Critical User Journeys (CUJs)

### CUJ 1: Operator enables `tdd-gate` rule pack and sees source edit blocked before test, allowed after Red test write or run

*   **Given**: Operator runs `npx thumbgate skill-pack install tdd-gate` (or sets `THUMBGATE_TDD_GATE=1`, `<cwd>/.thumbgate/tdd-gate.json`, or `config/pr-discipline.json` `tddGate.enabled: true`), and no test has been written or run in the current project session.
*   **When**: The agent calls `Edit` / `Write` / `MultiEdit` / `NotebookEdit` (or a canonicalized harness alias such as `write_file` / `edit_file`) on `scripts/feature.js`.
*   **Then**: `PreToolUse` denies the call with `[GATE:tdd-gate] ...` instructing the agent to write a test or run a test suite first. After the agent writes `tests/feature.test.js` (`PostToolUse` records `testsWritten`) or runs `node --test tests/feature.test.js` (even if it fails Red via `PostToolUseFailure` or non-zero `PostToolUse` exit code, recording `testsRun`), a subsequent edit on `scripts/feature.js` is allowed.

### CUJ 2: Docs, configs, test harnesses, and test files remain unblocked

*   **Given**: `tdd-gate` is enabled and the session has no prior test activity.
*   **When**: The agent edits `README.md`, `config/gates/default.json`, `vitest.config.ts`, `.changeset/foo.md`, or `tests/feature.test.js`.
*   **Then**: `PreToolUse` allows the edit immediately; once a test file edit succeeds (`PostToolUse`), `testsWritten` is recorded so production source edits can proceed.

### CUJ 3: Operator override, hotfix bypass, and fail-open behavior

*   **Given**: `tdd-gate` blocks a source edit during an urgent hotfix.
*   **When**: The operator runs `npx thumbgate unblock tdd-gate --reason "hotfix"`, grants an `/override` `allow-once` / `disable-rule`, sets `THUMBGATE_HOTFIX_BYPASS=1`, sets `THUMBGATE_TDD_GATE=0`, or configures `mode: "warn"`.
*   **Then**: `gate-check` (`withPersonOverrides` / `applyEnforcementPosture`) and standalone `hook-pre-tool-use.js` (`applyPersonOverrides`) allow the edit through (as a warning when overridden or in `warn` mode). If ledger disk I/O or lock acquisition fails, `tdd-gate` fails open.

## Plan (Technical Architecture)

```text
  PreToolUse (canonicalized Edit/Write/MultiEdit/NotebookEdit)
       │
       ├── gate-check-core.js: THUMBGATE_HOTFIX_BYPASS=1 ──► skip tdd-gate
       │
       ▼
  gates-engine.js runAsyncCore (covers Claude, Cursor, MCP) / hook-pre-tool-use.js (standalone)
       │
       ├── isEnabled(cwd, env) == false ──► allow
       ├── extractTargetPaths has 0 source files (all test/exempt, or empty) ──► allow
       ├── locked read tdd-gate.json[projectKey::sessionKey] has fresh testWritten or testRun ──► allow
       └── any target path isSourceFile == true without test proof ──►
               mode=='warn' or overriddenByOwner('tdd-gate') -> warn
               otherwise -> deny ("[GATE:tdd-gate] ...") + withPersonOverrides()

  PostToolUse / PostToolUseFailure
       │
       ▼
  bin/cli.js observe-tool-result (edit tools short-circuit before loading gates-engine.js)
       │
       ├── PostToolUse (not PostToolUseFailure, not failed) + Edit-like + isTestFile ──► locked append testsWritten
       └── PostToolUse / PostToolUseFailure + Bash + isTestCommand && !interrupted ──► locked append testsRun
```

### Detailed Implementation Plan

1. **Create `scripts/tdd-gate.js`**:
   - **Defaults & Config Precedence (`loadConfig(options = {})`)**:
     - `DEFAULTS = { windowMinutes: 120, mode: 'block' }`.
     - Precedence for `enabled` (highest to lowest):
       1. `env.THUMBGATE_TDD_GATE`: `'0'|'false'|'off'` forces `enabled: false`; `'1'|'true'|'on'` forces `enabled: true`.
       2. `<cwd>/.thumbgate/tdd-gate.json` if `typeof cfg.enabled === 'boolean'`.
       3. `config/pr-discipline.json` (checked in `options.projectDir`, `env.CLAUDE_PROJECT_DIR`, `options.cwd`, `process.cwd()` in order) if `tddGate` has `typeof tddGate.enabled === 'boolean'`.
       4. `isSkillPackActive('tdd-gate', { cwd, env, feedbackDir })` in `<feedbackDir>/active-skill-packs.json`.
     - `windowMinutes` and `mode` (`'block' | 'warn'`) merge from defaults -> `config/pr-discipline.json` `tddGate` -> `.thumbgate/tdd-gate.json`, with `env.THUMBGATE_TDD_MODE` (`'warn'|'block'`) overriding `mode` if set.
   - **Session & Project Keying (`sessionLedgerKey(payload, options)`)**:
     - Resolves `sessionKey = resolveSessionKey(payload, { env })` (`scripts/session-key.js`, falling back through `session_id`, `sessionId`, `session.id`, host env vars, or `anon-<folderHash>-<n>`).
     - Resolves `projectKey = resolveLocalProject(cwd).projectKey` (`scripts/project-identity.js`).
     - Uses `${projectKey}::${sessionKey}` as the key in `tdd-gate.json` so different repositories never share unlock state even when `session_id` is omitted.
   - **Path Normalization & Classification**:
     - Normalize target paths relative to `cwd` (`path.relative(cwd, path.resolve(cwd, filePath))` when inside `cwd`, falling back to basename/relative tail without ancestor directories outside `cwd`) and convert separators to `/` so `/tmp/build-123/repo/src/app.js` never matches `build/` on an ancestor directory.
     - `extractTargetPaths(toolName, toolInput)`: canonicalize `toolName` and `toolInput` via `canonicalizeToolCall` (`scripts/harness-tool-names.js`); for `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, extract `file_path`, `notebook_path`, and `edits[].file_path` (deduplicated).
     - `isTestFile(filePath, cwd)`: requires a code/notebook extension (not `.md`/`.json`/`.txt`) AND matches relative test paths (`^(?:tests?|__tests__|specs?|e2e|integration|unit)\/` or `\/(?:tests?|__tests__|specs?|e2e|integration|unit)\/` or filename matching `\.(?:test|spec|e2e|integration)\.[a-z0-9]+$`, `_test\.[a-z0-9]+$`, `(?:^|\/)test_[^/]+\.[a-z0-9]+$`, `(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|swift|php)$`).
     - `isSourceFile(filePath, cwd)`: returns `false` if empty, `isTestFile`, inside exempt directories (`docs/`, `.changeset/`, `.github/`, `.claude/`, `.cursor/`, `.agents/`, `config/`, `node_modules/`, `dist/`, `build/`, `coverage/`, `vendor/`, `proof/`, `evals/`, `__mocks__/`, `fixtures/`, `test-utils/`, `migrations/`), or matching test/build/lint config filenames (`*.config.{js,mjs,cjs,ts,mts,cts}`, `jest.setup.*`, `vitest.setup.*`). Returns `true` only for recognized source extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.sh`, `.ipynb`).
   - **Test Command Detection (`isTestCommand(command)`)**:
     - Strips quoted string literals (`'...'`, `"..."`) and heredoc bodies before splitting on `&&`, `||`, `;` so `git commit -m "fix; npm test"` never counts as a test run.
     - Matches real test runner invocations (`node [...flags] --test`, `npm test`, `npm t`, `npm run test*`, `npx jest|vitest|mocha|ava|playwright|tsx --test`, `pnpm test`, `pnpm run test*`, `yarn test`, `bun test`, `deno test`, `pytest`, `uv run pytest`, `python -m pytest|unittest`, `go test`, `cargo test`, `rspec`, `rake test`, `mvn test`, `gradle test`, `./gradlew test`, `dotnet test`, `phpunit`, `mix test`, `swift test`, `ctest`, `make test`), excluding `--help`/`--version`/`--list` probes.
     - On `PostToolUseFailure` for compound commands, only records `testsRun` when the first non-probe segment is itself a test command (or when a standalone test segment ran), avoiding false unlocks when `lint && npm test` fails during `lint`.
   - **Atomic Locked Ledger (`ledgerPath` + `withFileLedgerLock`)**:
     - Single shared ledger file `<ledgerDir>/tdd-gate.json` where `ledgerDir` is `env.THUMBGATE_TDD_LEDGER_DIR || env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || os.homedir(), '.thumbgate', 'pr-discipline')`.
     - Every write (`recordResult`) acquires `withFileLedgerLock(`${file}.lock`, ..., { waitForWriter: true })` from `scripts/file-ledger-lock.js`, prunes entries older than `windowMinutes`, writes `${file}.${pid}.tmp`, and renames atomically. Fails open if lock/disk I/O throws.
   - **`recordResult(payload, options)`**:
     - Canonicalizes `tool_name` / `tool_input` via `canonicalizeToolCall`.
     - Rejects `hook_event_name === 'PostToolUseFailure'` for edit tools (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) and checks `failed(payload)` so failed edits never record `testsWritten`.
     - Records `testsWritten` on successful test-file edits; records `testsRun` on `PostToolUse` or `PostToolUseFailure` (when `tool_response?.interrupted !== true`) for `Bash` test commands.
   - **`evaluatePre(payload, options)`**:
     - If `!cfg.enabled`, return `{ deny: false }`.
     - Extracts paths via `extractTargetPaths`; filters to `sourcePaths = paths.filter((p) => isSourceFile(p, cwd))`. If `sourcePaths.length === 0`, return `{ deny: false }`.
     - Reads ledger entry for `${projectKey}::${sessionKey}`; if within `windowMinutes` and (`testsWritten.length > 0` || `testsRun.length > 0`), return `{ deny: false }`.
     - Otherwise builds `reason = '[GATE:tdd-gate] TDD rule pack: write a failing test or run a test command before editing production source (' + relDisplay + '). Start with a test file or test run (Red before Green), or run \`npx thumbgate unblock tdd-gate --reason "..."\`.'` and returns `{ deny: cfg.mode !== 'warn', warn: cfg.mode === 'warn', rule: 'tdd-gate', reason }`.

2. **Add built-in rule pack to `scripts/skill-packs.js`, `config/skill-packs/`, and `bin/cli.js`**:
   - Add `'tdd-gate'` to `BUILTIN_PACKS` in `scripts/skill-packs.js` and commit `config/skill-packs/tdd-gate.json` + `config/skill-packs/tdd-gate/references/red-green-cycle.md`.
   - Update `installSkillPackRules(name, options = {})` to accept `{ cwd, env, feedbackDir }`, pass `feedbackDir` to `contextfs` (writing via resolved `feedbackDir`), and record `name` in `<feedbackDir>/active-skill-packs.json`. Add `isSkillPackActive(name, options)`, `listActiveSkillPacks(options)`, and `deactivateSkillPack(name, options)` (which clears the active pack flag and removes `metadata.skillPack === name` prevention rule JSON files from `<feedbackDir>/rules`).
   - Add `skill-pack` (alias `pack`) CLI command in `bin/cli.js`: `list`, `install <name>`, `uninstall <name>`, `status` (with `--json` support).

3. **Wire `gates-engine.js`, `gate-check-core.js`, `hook-pre-tool-use.js`, `auto-wire-hooks.js`, `hooks/hooks.json`, and `bin/cli.js`**:
   - `scripts/gates-engine.js`: in `runAsyncCore` (post-`canonicalizeHookInput` and post-`evaluateUnconditionalHardFloor`), evaluate `tdd-gate` when `result` is not already blocking, returning `{ decision: 'deny', gate: 'tdd-gate', message: reason, severity: 'high' }` (or `'warn'` in `warn` mode); update `applyEnforcementPosture` so `result.gate === 'tdd-gate' && !overriddenByOwner('tdd-gate')` preserves `'deny'` (just like `knowledge-conflict-gate` on L559), while `overriddenByOwner('tdd-gate')` downgrades to `'warn'`. This covers `gate-check`, Cursor, and MCP `gate_check` uniformly and automatically stays behind `THUMBGATE_HOTFIX_BYPASS === '1'` in `scripts/gate-check-core.js`.
   - `scripts/hook-pre-tool-use.js`: when `!pairedWithGateCheck()`, evaluate `tdd-gate` inside `settingsOnlyFloor` (or right after `settingsOnlyFloor`) AND pass denials through `adminOverride.dashboard.applyPersonOverrides` so standalone `hook-pre-tool-use.js` respects `/override` (`allow-once` / `disable-rule`) and logs to `override-recent-blocks.json`.
   - `bin/cli.js`: in `observeToolResult()`, fast-path edit tools (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, and canonical aliases) to run `tdd-gate.recordResult(input)` and return `{}` immediately BEFORE `require('./gates-engine')`, keeping zero `gates-engine` startup cost on file edits.
   - `scripts/auto-wire-hooks.js` and `hooks/hooks.json`: expand `OBSERVE_TOOL_MATCHER` to `^(?:Bash|Shell|bash|Edit|Write|MultiEdit|NotebookEdit)$|teams.*(send|reply|post_message)` and update `hookAlreadyPresent` / `pruneLegacyHookEntries` / `wireClaudeHooks` / `upsertCodexHook` so existing `observe-tool-result` entries whose `matcher !== hookDef.matcher` are replaced cleanly during `thumbgate init` / `cloud-setup`.
   - `package.json`: include `scripts/tdd-gate.js` in `files`.
   - `docs/guides/anti-babysitting-gates.md`: document `tdd-gate` and mark `config/pr-discipline.json` references with `<!-- docs-ref-ignore: ... -->`.

4. **Tests & Changeset**:
   - `tests/tdd-gate.test.js`: unit and subprocess integration tests covering path/command classification, multi-path `MultiEdit`, ancestor-dir traps (`/tmp/build-123/...`), config precedence, locked concurrent writes, cross-repo session isolation, Red test fail (`PostToolUseFailure`) unlocking source edits, failed `Edit` (`PostToolUseFailure`) NOT unlocking source edits, `warn` mode, `thumbgate unblock tdd-gate`, `THUMBGATE_HOTFIX_BYPASS=1`, `skill-pack install/uninstall` CLI, `gate-check` + `observe-tool-result` end-to-end flow, and fail-open behavior.
   - `tests/metaclaw-features.test.js`: test `tdd-gate` in `BUILTIN_PACKS` and `installSkillPackRules` / `deactivateSkillPack` with isolated `feedbackDir`.
   - `tests/auto-wire-hooks.test.js`: update expected `PostToolUse[1].matcher` and add a test verifying existing `observe-tool-result` hooks with the old matcher are upgraded in place.
   - `.changeset/tg-13-tdd-gate-rule-pack.md`: patch changeset.

## Alternatives Considered

### Alternative A: Integrate enforcement inside `scripts/gates-engine.js` (`runAsyncCore`) vs. only inside `scripts/gate-check-core.js`

*   **Pros of `gates-engine.js`**: Automatically enforces across Claude Code (`gate-check`), Cursor (`cursor-shell-gate.js`), and MCP `gate_check` (`adapters/mcp/server-stdio.js`); receives canonicalized tool names/inputs (`write_file`, `edit_file`, `path`); integrates natively with `applyEnforcementPosture`, `overriddenByOwner`, `recordStat`, and `block-log`.
*   **Cons of `gate-check-core.js`-only**: Cursor, MCP, and non-Claude harnesses bypass `gate-check-core.js` or receive uncanonicalized tool names.
*   **Decision**: Integrate inside `scripts/gates-engine.js` (`runAsyncCore` + `applyEnforcementPosture`) and keep standalone `hook-pre-tool-use.js` aligned when `!pairedWithGateCheck()`.

### Alternative B: Locked shared ledger (`withFileLedgerLock`) vs. unlocked shared JSON (`three-strikes-gate.js` pattern)

*   **Pros of locked shared ledger**: Prevents lost updates when parallel tool calls or concurrent subagents invoke `observe-tool-result` simultaneously while keeping a single easy-to-inspect `tdd-gate.json` file that prunes expired entries.
*   **Cons of unlocked shared JSON**: Concurrent writes race between `readLedger` and `renameSync`, dropping recorded test runs.
*   **Decision**: Use `withFileLedgerLock` (`scripts/file-ledger-lock.js`) around ledger mutations, failing open if lock acquisition throws.

### Alternative C: Advisory-only prevention rules without a PreToolUse gate

*   **Pros**: Zero changes to hooks or `gates-engine.js`.
*   **Cons**: Agents ignore advisory rules under pressure; fails TG-13's requirement to block source edits without a prior test.
*   **Decision**: Rejected by author: enforce deterministically in `PreToolUse` when `tdd-gate` is enabled.

## Risks & Mitigations

*   **Risk — Existing users miss `Edit`/`Write` `PostToolUse` hooks after upgrade**: If `auto-wire-hooks.js` only matches command strings, existing `~/.claude/settings.json` / `~/.codex/config.json` keep the old Bash-only matcher and permanently block `tdd-gate` adopters. **Mitigation**: Update `pruneLegacyHookEntries` and `hookAlreadyPresent` to compare `entry.matcher` and replace stale `observe-tool-result` entries on `init`/`cloud-setup`.
*   **Risk — Concurrent write race or cross-repo leakage**: Parallel subagents or missing `session_id` payloads could overwrite ledger state or unlock Repo B from Repo A. **Mitigation**: Protect writes with `withFileLedgerLock` and key entries by `${projectKey}::${resolveSessionKey(...)}`.
*   **Risk — Latency overhead on every file edit**: `observe-tool-result` loading `gates-engine.js` (~430 modules) on every `Edit`/`Write` even when `tdd-gate` is off. **Mitigation**: Short-circuit edit tools in `observeToolResult()` before `require('./gates-engine')`.
*   **Risk — False positives locking out non-code or test-setup edits**: Blocking `.md`, `config/`, or `vitest.config.ts` stops legitimate pre-test setup. **Mitigation**: Exempt non-code extensions, test/config dirs, and runner config files; preserve `npx thumbgate unblock tdd-gate` and `THUMBGATE_HOTFIX_BYPASS=1`.
*   **Risk — Corrupt ledger or I/O error wedging edits**: Disk permissions or malformed JSON could block all coding. **Mitigation**: Fail open on any ledger read/parse/lock error.

## Non-Functional Requirements

*   **Latency**: `tdd-gate` reads one bounded JSON ledger (`tdd-gate.json`) synchronously (<2ms) and `observeToolResult()` short-circuits edit tools before loading `gates-engine.js`.
*   **Safety & Rollback**: Opt-in by default; `THUMBGATE_TDD_GATE=0`, `npx thumbgate skill-pack uninstall tdd-gate`, or `npx thumbgate unblock tdd-gate` disables/lifts enforcement immediately; fails open on I/O or JSON parse errors.
*   **Packaging**: `scripts/tdd-gate.js` and `config/skill-packs/tdd-gate*` are included in the npm package tarball (`package.json` `files`).

## Files

Exact repository paths touched by this change:

*   `scripts/tdd-gate.js`
*   `scripts/skill-packs.js`
*   `scripts/gates-engine.js`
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
*   `tests/auto-wire-hooks.test.js`
*   `.changeset/tg-13-tdd-gate-rule-pack.md`
