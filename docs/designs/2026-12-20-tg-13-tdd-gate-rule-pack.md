# TG-13: TDD Gate as Built-in Rule Pack

*   **Author:** Antigravity (CTO session `antigravity-tg-13`)
*   **Status:** Proposed (Round 3 — resolves all Round-2 design critic findings)
*   **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

Agents routinely jump straight to editing production code without writing or running a test first, producing untested changes and guess-fix loops. ThumbGate already ships built-in skill packs (`scripts/skill-packs.js`, `config/skill-packs/`), `contextfs` local rule storage (`scripts/contextfs.js`), and PreToolUse/PostToolUse hook enforcement (`scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `bin/cli.js` `observe-tool-result`). This design adds `tdd-gate` as a built-in, opt-in rule pack and deterministic PreToolUse/PostToolUse gate that blocks file-edit tool calls targeting production source files until the current project session has recorded at least one test-file write/edit or test-command run within `windowMinutes` (default `120`, Red before Green).

## Glossary of Repo Mechanisms Referenced

*   **`contextfs` (`scripts/contextfs.js`)**: ThumbGate's local JSON store under `<feedbackDir>/contextfs/` (resolved via `scripts/feedback-paths.js` `resolveFeedbackDir({ cwd, env })` unless `THUMBGATE_CONTEXTFS_DIR` is set). `registerPreventionRules` writes rule JSON files into `<contextFsRoot>/rules/`, indexes them in `index.json`, and appends `provenance` entries.
*   **L3 reference (`config/skill-packs/<pack>/references/*.md`)**: Progressive-disclosure markdown loaded on demand via `loadSkillResource(packName, resourceName)`.
*   **Shared `PreToolUse` evaluation (`scripts/gates-engine.js` -> `runAsyncCore` / `runCore`)**: Canonical gate evaluator called by `gate-check` (`scripts/gate-check-core.js`), Cursor (`scripts/cursor-shell-gate.js`), and MCP `gate_check` (`adapters/mcp/server-stdio.js`). When Claude Code runs `hook-pre-tool-use.js` paired with `gate-check` (`pairedWithGateCheck() === true`), `gate-check` owns full policy evaluation; when standalone (`!pairedWithGateCheck()`), `hook-pre-tool-use.js` enforces `settingsOnlyFloor` plus `tdd-gate`.
*   **Admin overrides (`scripts/admin-override.js`, `withPersonOverrides`, `overriddenByOwner`)**: Non-catastrophic gates outside `DEFAULT_HARD_BLOCK_GATE_IDS` can be lifted temporarily via `npx thumbgate unblock <gate> --reason "..."` (`admin-overrides.json`, checked by `overriddenByOwner`) or `/override` (`allow-once` / `disable-rule`, checked by `applyPersonOverrides`).

## The Problem

1. ThumbGate's `BUILTIN_PACKS` (`stripe-integration`, `railway-deploy`, `database-migration`, `database-agent-safety`) only inject advisory prevention rules into `contextfs` with no CLI subcommand, no feedback-dir scoping in `contextfs.js`, and no runtime PreToolUse enforcement for TDD.
2. `hooks/hooks.json` and `scripts/auto-wire-hooks.js` restrict `OBSERVE_TOOL_MATCHER` (`PostToolUse` and Claude Code `PostToolUseFailure`) to `Bash|Shell|bash` and `teams.*`, omitting `Edit`/`Write`/`MultiEdit`/`NotebookEdit` and non-Claude harness aliases from `scripts/harness-tool-names.js`. Also, `auto-wire-hooks.js` skips updating `entry.matcher` when the hook command string is unchanged.
3. Adding an always-on block would break non-TDD sessions and existing tests; `tdd-gate` must be opt-in, protected against agent tampering (`self-protect-config`), lock-safe without cross-session contention, isolated per project and session, and overridable across both paired and standalone hooks.

## Goals

*   Register `tdd-gate` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) and commit `config/skill-packs/tdd-gate.json` plus L3 reference `config/skill-packs/tdd-gate/references/red-green-cycle.md`.
*   Plumb `{ cwd, env, feedbackDir }` through `scripts/skill-packs.js` (`installSkillPackRules`, `deactivateSkillPack`, `isSkillPackActive`) and `scripts/contextfs.js` (`registerPreventionRules`, `writeContextObject`, `ensureContextFs`, `removePreventionRulesByMeta`), persisting activation in `<feedbackDir>/active-skill-packs.json` and cleaning up `<contextFsRoot>/rules/` + `index.json` on uninstall.
*   Expose `thumbgate skill-pack list|install <name>|uninstall <name>|status [--json]` (with `pack` alias) in `bin/cli.js`.
*   Track per-session, per-project test activity in per-session-and-project ledger files (`<ledgerDir>/tdd-<hash16>.json`) protected by `withFileLedgerLock` (`scripts/file-ledger-lock.js`), eliminating cross-session lock contention while keeping writes atomic.
*   Protect `.thumbgate/tdd-gate.json`, `active-skill-packs.json`, `tdd-gate-*.json` / `tdd-*.json`, and `config/pr-discipline.json` via `self-protect-config` (`scripts/gates-engine.js`) so agents cannot disable the gate or forge test proof.
*   Enforce `tdd-gate` uniformly inside `scripts/gates-engine.js` (`runAsyncCore` and `runCore`, post-`applyEnforcementPosture`) and standalone `scripts/hook-pre-tool-use.js` (respecting `THUMBGATE_HOTFIX_BYPASS=1`, `isOverrideActive('tdd-gate')`, and `applyPersonOverrides`), while bypassing stateless MCP `gate_check` (`skipTddGate: true`) and wiring Cursor `recordCursorEvent` on `afterShellExecution`.
*   Upgrade existing `observe-tool-result` matchers in `scripts/auto-wire-hooks.js` across all canonicalizable edit/shell tool names whenever `entry.matcher !== hookDef.matcher`, and short-circuit `observeToolResult()` in `bin/cli.js` for edit tools before loading `gates-engine.js`.

## Non-Goals

*   Parsing `Bash` commands for inline shell file creation (`cat > src/app.js`) — avoided to prevent false blocks on shell diagnostics and test pipelines; file-edit tools (including all harness aliases canonicalized by `scripts/harness-tool-names.js`) are the enforced surface.
*   Enforcing `tdd-gate` on stateless MCP `gate_check` (`adapters/mcp/server-stdio.js`) — MCP has no `PostToolUse` hook event to record test writes/runs, so `gate_check` passes `skipTddGate: true` to prevent one-way lockouts.
*   Adding `tdd-gate` to `DEFAULT_HARD_BLOCK_GATE_IDS` or adding `PostToolUseFailure` to `CODEX_HOOKS` (Codex sends test exit codes via `PostToolUse`).

## Critical User Journeys (CUJs)

### CUJ 1: Operator enables `tdd-gate` rule pack and sees source edit blocked before test, allowed after Red test write or run

*   **Given**: Operator runs `npx thumbgate skill-pack install tdd-gate` (or sets `THUMBGATE_TDD_GATE=1`, `<cwd>/.thumbgate/tdd-gate.json`, or `config/pr-discipline.json` `tddGate.enabled: true`), and no test has been written or run in the current project session.
*   **When**: The agent calls `Edit` / `Write` / `MultiEdit` / `NotebookEdit` (or a canonicalized harness alias such as `write_file` / `edit_file`) on `scripts/feature.js`.
*   **Then**: `PreToolUse` denies the call with `[GATE:tdd-gate] ...` instructing the agent to write a test or run a test suite first. After the agent writes `tests/feature.test.js` (`PostToolUse` records `testsWritten`) or runs `node --test tests/feature.test.js` (even if it fails Red via `PostToolUseFailure` or non-zero `PostToolUse` exit code, recording `testsRun`), a subsequent edit on `scripts/feature.js` is allowed.

### CUJ 2: Docs, configs, test harnesses, and test files remain unblocked (while fixture edits do not unlock source edits)

*   **Given**: `tdd-gate` is enabled and the session has no prior test activity.
*   **When**: The agent edits `README.md`, `vitest.config.ts`, `.changeset/foo.md`, or `tests/feature.test.js`.
*   **Then**: `PreToolUse` allows the edit immediately; once a real test file edit (`tests/feature.test.js`) succeeds on `PostToolUse`, `testsWritten` is recorded. Editing `tests/fixtures/data.js` or `tests/__mocks__/db.js` is allowed, but does NOT record `testsWritten` and does NOT unlock production source edits.

### CUJ 3: Operator override, hotfix bypass, tamper resistance, and fail-open behavior

*   **Given**: `tdd-gate` is active and blocking a source edit.
*   **When**: The operator runs `npx thumbgate unblock tdd-gate --reason "hotfix"`, grants an `/override` `allow-once` / `disable-rule`, sets `THUMBGATE_HOTFIX_BYPASS=1`, or sets `THUMBGATE_TDD_GATE=0`; conversely, if an agent tries to `Write` `.thumbgate/tdd-gate.json` or `active-skill-packs.json`.
*   **Then**: Operator overrides and hotfix bypass allow the edit through cleanly in both paired (`gate-check`) and standalone (`hook-pre-tool-use.js`) modes; agent writes to `tdd-gate` config/state files are blocked by `self-protect-config`; and ledger disk/lock I/O errors fail open.

## Plan (Technical Architecture)

```text
  PreToolUse (canonicalized Edit/Write/MultiEdit/NotebookEdit)
       │
       ├── THUMBGATE_HOTFIX_BYPASS=1 (gate-check-core & standalone hook-pre-tool-use) ──► skip tdd-gate
       ├── MCP gate_check (skipTddGate: true) ──► skip tdd-gate
       │
       ▼
  gates-engine.js (runAsyncCore / runCore, post-applyEnforcementPosture) & standalone hook-pre-tool-use.js
       │
       ├── self-protect-config blocks writes to .thumbgate/tdd-gate.json, active-skill-packs.json, pr-discipline.json
       ├── isEnabled(cwd, env) == false ──► allow
       ├── extractTargetPaths has 0 source files (all test/exempt, or empty) ──► allow
       ├── read per-session ledger tdd-<hash16>.json (fresh within windowMinutes) has testsWritten or testsRun ──► allow
       └── any target path isSourceFile == true without test proof ──►
               mode=='warn' or overriddenByOwner('tdd-gate') -> warn (ownerOverride: true)
               otherwise -> deny ("[GATE:tdd-gate] ...") + applyPersonOverrides()

  PostToolUse / PostToolUseFailure / Cursor afterShellExecution
       │
       ▼
  bin/cli.js observe-tool-result (edit tools short-circuit before loading gates-engine.js)
       │
       ├── !isEnabled ──► return immediately (zero ledger I/O)
       ├── hook_event_name !== 'PostToolUseFailure' && !failed(payload) && Edit-like && isTestFile ──► locked append testsWritten
       └── Bash && isTestCommand(cmd, isFailure) && !interrupted ──► locked append testsRun
```

### Detailed Implementation Plan

1. **Create `scripts/tdd-gate.js`**:
   - **Unified `cwd` Resolution (`resolveTddCwd(payload, options)`)**:
     - Precedence: `options.projectDir || options.cwd || payload.cwd || (Array.isArray(payload.workspace_roots) && payload.workspace_roots[0]) || env.CLAUDE_PROJECT_DIR || process.cwd()`.
   - **Defaults & Config Precedence (`loadConfig(options = {})`)**:
     - `DEFAULTS = { windowMinutes: 120, mode: 'block' }`.
     - Precedence for `enabled` (highest to lowest):
       1. `env.THUMBGATE_TDD_GATE`: `'0'|'false'|'off'` forces `enabled: false`; `'1'|'true'|'on'` forces `enabled: true`.
       2. `<cwd>/.thumbgate/tdd-gate.json` if `typeof cfg.enabled === 'boolean'`.
       3. `config/pr-discipline.json` (checked in `options.projectDir`, `env.CLAUDE_PROJECT_DIR`, `options.cwd`, `cwd`) if `tddGate` has `typeof tddGate.enabled === 'boolean'`.
       4. `isSkillPackActive('tdd-gate', { cwd, env, feedbackDir })` in `<feedbackDir>/active-skill-packs.json`.
     - `windowMinutes` and `mode` (`'block' | 'warn'`) merge from `DEFAULTS` -> `config/pr-discipline.json` `tddGate` -> `.thumbgate/tdd-gate.json`, with `env.THUMBGATE_TDD_MODE` (`'warn'|'block'`) overriding `mode` if set.
   - **Session & Project Keying (`sessionLedgerId(payload, options)`)**:
     - Resolve `cwd = resolveTddCwd(payload, options)` and `projectKey = resolveLocalProject(cwd).projectKey` (`scripts/project-identity.js`).
     - Resolve explicit session ID in order: `payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || (payload.session && payload.session.id) || env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CODEX_SESSION_ID || env.CURSOR_SESSION_ID || env.CURSOR_TRACE_ID || env.THUMBGATE_SESSION_ID`.
     - When no explicit session ID is present, fall back read-only (no `anon-session.json` mutation) to `anon-${sha256(projectKey).slice(0, 10)}`, whose lifetime is bounded cleanly by `windowMinutes` (default 120 min) in the ledger file itself.
     - Combine as `compositeKey = ${projectKey}::${sessionKey}` and store in a dedicated per-session-and-project ledger file `<ledgerDir>/tdd-${sha256(compositeKey).slice(0, 16)}.json` so concurrent sessions never contend for the same lock file.
   - **Symlink-Safe Path Normalization & Classification**:
     - Normalize `cwd` and target `filePath` via `existingRealPath` (`scripts/feedback-scope.js`) so macOS `/tmp` -> `/private/tmp` symlinks match. Compute POSIX relative path when inside `realCwd`; if outside `realCwd`, retain full normalized POSIX path.
     - `extractTargetPaths(toolName, toolInput)`: canonicalize via `canonicalizeToolCall` (`scripts/harness-tool-names.js`); for `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, extract `file_path`, `notebook_path`, and `edits[].file_path` (deduplicated).
     - `isTestFile(filePath, cwd)`: case-insensitive (`/i`) check requiring a code/notebook extension (not `.md`/`.json`/`.txt`) AND NOT inside `fixtures/`, `__mocks__/`, `test-utils/`, `mocks/` AND matching test path (`^(?:tests?|__tests__|specs?|e2e|integration|unit)\/` or `\/(?:tests?|__tests__|specs?|e2e|integration|unit)\/` or filename matching `\.(?:test|spec|e2e|integration)\.[a-z0-9]+$`, `_test\.[a-z0-9]+$`, `(?:^|\/)test_[^/]+\.[a-z0-9]+$`, `(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|swift|php)$`).
     - `isSourceFile(filePath, cwd)`: case-insensitive (`/i`) check returning `false` if empty, `isTestFile`, inside exempt directories (`docs/`, `.changeset/`, `.github/`, `.claude/`, `.cursor/`, `.agents/`, `config/`, `node_modules/`, `dist/`, `build/`, `coverage/`, `vendor/`, `proof/`, `evals/`, `__mocks__/`, `fixtures/`, `test-utils/`, `migrations/`), or matching runner/build/lint config filenames (`*.config.{js,mjs,cjs,ts,mts,cts}`, `jest.setup.*`, `vitest.setup.*`). Returns `true` only for recognized source extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.c`, `.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.php`, `.scala`, `.ex`, `.exs`, `.dart`, `.sh`, `.ipynb`). (Shell scripts `.sh` under `scripts/`/`bin/` are intentionally treated as source code, while `.github/`/`docs/`/`config/` remain exempt.)
   - **Test Command Detection (`isTestCommand(command, options = {})`)**:
     - Strips heredoc bodies and `-m "..."`/`--message="..."` flag string arguments (without blindly stripping `npm run "test:unit"` or `sh -c "npm test"`), unwraps `sh -c "..."` / `bash -c "..."`, and splits on `&&`, `||`, `;`, `|`, `&`, `\n`.
     - Strips leading `VAR=val` env assignments and `cd <dir>` prefixes from each segment, and normalizes surrounding token quotes.
     - Matches real test runner invocations (`node [...flags] --test`, `npm test`, `npm t`, `npm run test*`, `npx jest|vitest|mocha|ava|playwright|tsx --test`, `pnpm test`, `pnpm run test*`, `yarn test`, `bun test`, `deno test`, `pytest`, `uv run pytest`, `python[3] -m pytest|unittest`, `go test`, `cargo test`, `rspec`, `rake test`, `mvn test`, `gradle test`, `./gradlew test`, `dotnet test`, `phpunit`, `mix test`, `swift test`, `ctest`, `make test`), excluding `--help`/`--version`/`--list` probes.
     - When `options.isFailure === true` (`PostToolUseFailure` or failed `Bash` compound run), only returns `true` if the first non-probe/non-`cd`/non-env segment is itself a test command (so `lint && npm test` failing during `lint` never unlocks source edits).
   - **Locked Ledger & `failed(payload)`**:
     - `ledgerPath(compositeKey, options)` resolves `<ledgerDir>/tdd-${hash16}.json` (`env.THUMBGATE_TDD_LEDGER_DIR || env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || os.homedir(), '.thumbgate', 'pr-discipline')`).
     - `recordResult(payload, options)` returns `null` immediately when `!cfg.enabled`. Rejects `hook_event_name === 'PostToolUseFailure'` for edit tools, checks `failed(payload)` (`PostToolUseFailure`, `payload.error`, `tool_response.is_error === true`, `tool_response.isError === true`, `tool_response.success === false`, `tool_response.ok === false`, or numeric `exit_code`/`exitCode`/`returnCode`/`code !== 0`). Uses `withFileLedgerLock(`${file}.lock`, ..., { waitForWriter: true })` (plus bounded local retry on `THUMBGATE_LEDGER_BUSY` up to 400ms total before failing open) and atomic `${file}.${pid}.tmp` -> `fs.renameSync`.
   - **`evaluatePre(payload, options)`**:
     - Returns `{ deny: false }` when `!cfg.enabled` or `sourcePaths.length === 0`.
     - Reads session ledger; if fresh (`now - lastTestActivityAt <= windowMinutes * 60_000`) and (`testsWritten.length > 0` || `testsRun.length > 0`), returns `{ deny: false }`.
     - Otherwise returns `{ deny: cfg.mode !== 'warn', warn: cfg.mode === 'warn', rule: 'tdd-gate', reason: '[GATE:tdd-gate] ...' }`.

2. **Plumb `contextfs.js`, `skill-packs.js`, `config/skill-packs/`, and `bin/cli.js`**:
   - `scripts/contextfs.js`: add optional `{ feedbackDir, cwd, env }` support to `getContextFsRoot`, `contextFsPath`, `ensureContextFs`, `indexContextObject`, `recordProvenance`, `writeContextObject`, and `registerPreventionRules(markdown, metadata, options)` (backward-compatible), plus `removePreventionRulesByMeta({ skillPack, feedbackDir, cwd, env })` operating on `<contextFsRoot>/rules`, `index.json`, and `provenance`.
   - `scripts/skill-packs.js`: add `'tdd-gate'` to `BUILTIN_PACKS`; update `installSkillPackRules(name, options)` to pass `{ feedbackDir, cwd, env }` to `contextfs` and record `name` in `<feedbackDir>/active-skill-packs.json`; add `isSkillPackActive`, `listActiveSkillPacks`, and `deactivateSkillPack` (clears active state + calls `removePreventionRulesByMeta({ skillPack: name, ... })`).
   - Commit `config/skill-packs/tdd-gate.json` and `config/skill-packs/tdd-gate/references/red-green-cycle.md`.
   - `bin/cli.js`: add `skill-pack` (alias `pack`) subcommands `list`, `install <name>`, `uninstall <name>`, `status` (`--json` supported).

3. **Wire `gates-engine.js`, `hook-pre-tool-use.js`, `cursor-shell-gate.js`, `adapters/mcp/server-stdio.js`, `auto-wire-hooks.js`, `hooks/hooks.json`, and `bin/cli.js`**:
   - `scripts/gates-engine.js`:
     - Add `tdd-gate.json(?:\.lock)?`, `tdd-[0-9a-f]+\.json(?:\.lock)?`, `active-skill-packs\.json` to `LEARNED_RULE_STORE_FILE` and `config\/pr-discipline\.json`, `\.thumbgate\/tdd-gate\.json` to `SELF_PROTECT_CONFIG_TARGET_PATTERN` / `SELF_PROTECT_CONFIG_COMMAND_PATTERN`.
     - Add shared `evaluateTddGateForEngine(input, runOptions)` called in both `runAsyncCore` and `runCore` **after** `posturedResult = applyEnforcementPosture(result)`: only runs when `!isBlockingDecision(posturedResult)`, `runOptions.skipTddGate !== true`, and `!(runOptions.approvedGateIds || []).includes('tdd-gate')`. Avoid returning early on `securityScan` warn at L7644/L7710 before `tdd-gate` runs.
     - In `applyEnforcementPosture`: handle `result.gate === 'tdd-gate'` explicitly in both `live` and `sidecar` modes — if `overriddenByOwner('tdd-gate')`, return `{ ...warnOnlyResult(result), governanceMode: mode, alignmentLayer, ownerOverride: true }`; otherwise preserve `decision: 'deny'`.
   - `adapters/mcp/server-stdio.js`: pass `{ skipTddGate: true }` into `gatesEngine.runAsync(...)` for stateless `gate_check`.
   - `scripts/cursor-shell-gate.js`: in `recordCursorEvent` (`afterShellExecution`), call `tdd-gate.recordResult` for `payload.command` (fail-open).
   - `scripts/hook-pre-tool-use.js`: when `!pairedWithGateCheck()` and `!isTrueEnv(process.env.THUMBGATE_HOTFIX_BYPASS)`, evaluate `tdd-gate` (after `settingsOnlyFloor`); check `adminOverride.isOverrideActive('tdd-gate')` (downgrade to warning) and run any denial through `adminOverride.dashboard.applyPersonOverrides` before deciding `block()` vs `contextParts.push(...)`.
   - `bin/cli.js`: in `observeToolResult()`, fast-path canonicalized edit tools (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) to invoke `tdd-gate.recordResult(input)` and return `{}` **before** `require('./gates-engine')`; also invoke `tdd-gate.recordResult(input)` (fail-open, early-exit when disabled) on `Bash`.
   - `scripts/auto-wire-hooks.js` & `hooks/hooks.json`: expand `OBSERVE_TOOL_MATCHER` to include all canonicalizable edit and shell aliases (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `edit_file`, `write_file`, `create_file`, `write_to_file`, `replace_in_file`, `apply_diff`, `insert_content`, `search_and_replace`, `str_replace_editor`, `Bash`, `Shell`, `bash`, `shell`, `shell_command`, `exec_command`, `local_shell`, `container.exec`, `powershell`, `pwsh`, `terminal`, `run_command`, `execute_command`, `run_terminal_cmd`, plus `teams.*`). Keep 2-arg `hookAlreadyPresent(hookArray, command)` backward-compatible while adding optional `expectedMatcher` to `hookAlreadyPresent` and `pruneLegacyHookEntries` so existing `observe-tool-result` entries with stale matchers are replaced on `init` / `cloud-setup`.
   - `package.json`: include `scripts/tdd-gate.js` in `files`.
   - `docs/guides/anti-babysitting-gates.md`: document `tdd-gate` and mark `config/pr-discipline.json` with `<!-- docs-ref-ignore: ... -->`.

4. **Tests & Changeset**:
   - `tests/tdd-gate.test.js`: unit + subprocess tests for path/command classification, macOS `/tmp` realpath handling, `tests/fixtures/` exclusion, multi-path `MultiEdit`, quoted `git commit -m "fix; npm test"`, `lint && npm test` on `PostToolUseFailure`, config precedence, per-session locked writes under concurrency, cross-repo isolation, Red test fail unlocking, failed `Edit` NOT unlocking, `warn` mode, `thumbgate unblock tdd-gate`, `/override` `allow-once` in standalone mode, `THUMBGATE_HOTFIX_BYPASS=1`, MCP `skipTddGate`, `self-protect-config` blocking tampering, `skill-pack` CLI, and fail-open behavior.
   - `tests/metaclaw-features.test.js`: assert `tdd-gate` in `BUILTIN_PACKS` and `installSkillPackRules` / `deactivateSkillPack` cleanup with isolated `feedbackDir`.
   - `tests/auto-wire-hooks.test.js`: update expected `PostToolUse[1].matcher` and test upgrading stale `observe-tool-result` matchers in place.
   - `.changeset/tg-13-tdd-gate-rule-pack.md`: patch changeset.

## Alternatives Considered

### Alternative A: Integrate enforcement inside `scripts/gates-engine.js` (`runAsyncCore` / `runCore`) vs. only inside `scripts/gate-check-core.js`

*   **Pros of `gates-engine.js`**: Automatically enforces across Claude Code (`gate-check`), Cursor, and canonicalized tool calls (`write_file`, `edit_file`, `path`); integrates natively with `applyEnforcementPosture`, `overriddenByOwner`, `recordStat`, and `block-log`.
*   **Cons of `gate-check-core.js`-only**: Cursor and non-Claude harnesses miss `gate-check-core.js` or receive uncanonicalized tool names.
*   **Decision**: Integrate inside `scripts/gates-engine.js` (after `applyEnforcementPosture`), skip stateless MCP `gate_check` via `skipTddGate: true`, and keep standalone `hook-pre-tool-use.js` aligned when `!pairedWithGateCheck()`.

### Alternative B: Per-session locked ledger files (`tdd-<hash16>.json`) vs. single shared JSON ledger

*   **Pros of per-session-and-project ledger files**: Eliminates cross-session lock contention completely while `withFileLedgerLock` protects parallel tool calls within the same session.
*   **Cons of single shared file**: Parallel `observe-tool-result` calls from independent sessions compete on one 150ms lock.
*   **Decision**: Use per-session-and-project ledger files (`tdd-<hash16>.json`) protected by `withFileLedgerLock`.

### Alternative C: Advisory-only prevention rules without a PreToolUse gate

*   **Pros**: Zero changes to hooks or `gates-engine.js`.
*   **Cons**: Agents ignore advisory rules under pressure; fails TG-13's requirement to block source edits without a prior test.
*   **Decision**: Rejected by author: enforce deterministically in `PreToolUse` when `tdd-gate` is enabled.

## Risks & Mitigations

*   **Risk — Existing users miss `Edit`/`Write` `PostToolUse` hooks after upgrade**: If `auto-wire-hooks.js` only matches command strings, existing `~/.claude/settings.json` / `~/.codex/config.json` keep the old Bash-only matcher. **Mitigation**: Update `pruneLegacyHookEntries` and `hookAlreadyPresent` to compare optional `expectedMatcher` and replace stale `observe-tool-result` entries on `init`/`cloud-setup`.
*   **Risk — Agent tampering with `tdd-gate` config or ledger**: Without self-protection, an agent can `Write` `{"enabled":false}` to `.thumbgate/tdd-gate.json`. **Mitigation**: Protect `.thumbgate/tdd-gate.json`, `active-skill-packs.json`, `tdd-*.json`, and `config/pr-discipline.json` via `self-protect-config`.
*   **Risk — Stateless MCP `gate_check` deadlock**: MCP has no `PostToolUse` hook event. **Mitigation**: Pass `skipTddGate: true` from `adapters/mcp/server-stdio.js`.
*   **Risk — Latency overhead on every file edit**: `observe-tool-result` loading `gates-engine.js` on every `Edit`/`Write` when `tdd-gate` is off. **Mitigation**: Short-circuit edit tools in `observeToolResult()` before `require('./gates-engine')`, and short-circuit `recordResult` immediately when `!cfg.enabled`.
*   **Risk — False positives locking out non-code or test-setup edits**: Blocking `.md`, `config/`, or `vitest.config.ts` stops pre-test setup. **Mitigation**: Exempt non-code extensions, test/config dirs, and runner config files; preserve `npx thumbgate unblock tdd-gate` and `THUMBGATE_HOTFIX_BYPASS=1`.

## Non-Functional Requirements

*   **Latency**: `tdd-gate` reads one small per-session JSON file (`tdd-<hash16>.json`) synchronously (<2ms), and `observeToolResult()` short-circuits edit tools before loading `gates-engine.js`.
*   **Safety & Rollback**: Opt-in by default; `THUMBGATE_TDD_GATE=0`, `npx thumbgate skill-pack uninstall tdd-gate`, or `npx thumbgate unblock tdd-gate` disables/lifts enforcement immediately; fails open on I/O or lock errors.
*   **Packaging**: `scripts/tdd-gate.js` and `config/skill-packs/tdd-gate*` are included in the npm package tarball (`package.json` `files`).

## Files

Exact repository paths touched by this change:

*   `scripts/tdd-gate.js`
*   `scripts/skill-packs.js`
*   `scripts/contextfs.js`
*   `scripts/gates-engine.js`
*   `scripts/hook-pre-tool-use.js`
*   `scripts/cursor-shell-gate.js`
*   `scripts/auto-wire-hooks.js`
*   `adapters/mcp/server-stdio.js`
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
