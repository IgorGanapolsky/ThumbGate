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
*   Always allow edits to test code files, documentation, configuration (including `*.config.{js,ts,mjs,cjs}`), and non-code assets; record allowed test code edits and executed test runner commands (including failing red-phase runs) per `(session, repo)`.
*   Keep `tdd-gate` zero-regression by default: inactive unless opted in via `THUMBGATE_TDD_GATE`, `THUMBGATE_HARD_BLOCK_GATES`, or repo-scoped pack installation (`installSkillPackRules('tdd-gate', { cwd })`).
*   Protect `tdd-gate` configuration markers and session state files from agent tampering via self-protection rules in `scripts/gates-engine.js`.

## Non-Goals

*   Do not parse ASTs or enforce per-function coverage thresholds before allowing edits.
*   Do not enable blocking by default across repositories that have not opted into `tdd-gate` (including global strict-mode / `THUMBGATE_GOVERNANCE_MODE=live` sessions).
*   Do not modify `config/design-review-policy.json` or `scripts/design-review-gate.js`.

## Glossary of Existing Subsystems Referenced

*   **`gatesEngine` (`scripts/gates-engine.js`):** ThumbGate's core PreToolUse rule engine. Exposes `runAsync` / `runAsyncCore`, `runHardFloor` (synchronous unconditional checks for secrets, canary decoy credential files, catastrophic commands, and self-protection paths that never bypass even under `THUMBGATE_HOTFIX_BYPASS=1`), `overriddenByOwner(gateId)` (checks time-boxed owner overrides minted by `thumbgate unblock <gateId>`), `recordWarnOnlyFire(gateId)` (increments advisory stats), and `resolveGovernanceMode(env)` (`live`, `simulation`, `batch`, or `sidecar`).
*   **Self-protection patterns (`scripts/gates-engine.js`):** `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `LEARNED_RULE_STORE_DIR`, and `isSelfProtectConfigPath` enforce the `self-protect-config` hard floor in `runHardFloor`, preventing agents from editing or deleting ThumbGate's rule and state stores via `Edit`/`Write` or shell commands.
*   **`evaluateGateCheck` & `evaluateGateCheckInner` (`scripts/gate-check-core.js`):** The `PreToolUse` evaluation pipeline invoked by `thumbgate gate-check` before a tool executes. `evaluateGateCheckInner` evaluates pre-tool checks (`token-shunt-honesty.js` for untargeted large reads, `third-author-governance.js` for copyleft dependencies), honors `THUMBGATE_HOTFIX_BYPASS=1`, expands `apply_patch` payloads via `patchedEdits(input)`, runs `gatesEngine.runAsync` per edit via `judgeEachFile`, merges non-blocking warnings via `withWarnings`, and applies session `warn-budget` and `context-budget`. The outer `evaluateGateCheck` applies `withBaseline` (`security-baseline.js` shell/tool policy pack), `strictWarningsAsk` (upgrades high-risk warnings to `'ask'` under `THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live`), `forCodex`, and `withPersonOverrides` (honoring admin dashboard one-time overrides). `denyOutput` emits JSON with `decision: 'block'` and `permissionDecision: 'deny'`; `'ask'` prompts the human user to approve or reject the tool call.
*   **`observeToolResult` (`bin/cli.js`):** The `PostToolUse` / `PostToolUseFailure` hook handler (`thumbgate observe-tool-result`). Per `scripts/auto-wire-hooks.js` (`OBSERVE_TOOL_MATCHER = '^(?:Bash|Shell|bash)$|teams.*'`), Claude Code and Codex invoke `PostToolUse` (exit 0) and `PostToolUseFailure` (non-zero exit) for `Bash` commands, **not** for `Edit`/`Write` tool calls.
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
*   **When**: The agent creates or edits `tests/billing.test.js` (and `evaluateGateCheck` does not return `block`, `deny`, or `ask`), OR executes `node --test tests/billing.test.js` (observed via `PostToolUse` or `PostToolUseFailure` in `observeToolResult`, even if the test fails red), and then edits `src/billing.js`.
*   **Then**: The test edit or test run is recorded for `(session, repo)`, and the subsequent edit to `src/billing.js` is allowed.

### CUJ 3: Cross-repo and cross-session isolation

*   **Given**: A test was edited in `repo-a` during `session-1`.
*   **When**: The agent attempts to edit `/path/to/repo-b/src/app.js` (even if invoked from `repo-a`'s `cwd`) or edits `repo-a/src/app.js` in `session-2` where no test was written or run.
*   **Then**: `tdd-gate` resolves `repoRoot` from the target file path, sees no test recorded for `(session, repo-b)` or `(session-2, repo-a)`, and blocks the edit.

### CUJ 4: Warn mode, owner override, and hotfix bypass

*   **Given**: `THUMBGATE_TDD_GATE=warn` is set, OR the owner ran `thumbgate unblock tdd-gate` (`overriddenByOwner('tdd-gate') === true`), OR `THUMBGATE_HOTFIX_BYPASS=1` is set.
*   **When**: The agent edits a source file before any test is written or run.
*   **Then**: Under `warn` mode or `overriddenByOwner('tdd-gate')`, `evaluateGateCheck` allows the call with a `ThumbGate warning (tdd-gate, not blocked)` note. Under `THUMBGATE_TDD_GATE=0` or `THUMBGATE_HOTFIX_BYPASS=1`, `tdd-gate` does not warn or block.

## Technical Plan (Proposed Design)

### Architecture & Data Flow

```text
PreToolUse (scripts/gate-check-core.js)
  1. evaluateGateCheckInner (after THUMBGATE_HOTFIX_BYPASS=1 early exit):
     - Build edits = patchedEdits(input) (also expands MultiEdit edits[] paths if present).
     - Call tddGate.evaluateTddPreToolUse({ toolName, toolInput, edits, cwd, sessionId, env, gatesEngine })
       ONCE per tool call BEFORE gatesEngine.runAsync / judgeEachFile so blocked edits NEVER trip
       sequence-guard.js into marking sequence-state.json dirty:
         * If verdict.ok === false and verdict.mode === 'block':
             - Run gatesEngine.runHardFloor(edit) across edits FIRST so unconditional hard floors
               (secrets, canary files, self-protection) always take precedence over tdd-gate.
             - If no hard floor fired, return denyOutput('[GATE:tdd-gate] ' + verdict.reason).
         * If verdict.ok === false and verdict.mode === 'warn':
             - Push `ThumbGate warning (tdd-gate, not blocked): ${verdict.reason}` onto `warnings`
               and call `gatesEngine.recordWarnOnlyFire('tdd-gate')` once per tool call so
               `withWarnings`, `warn-budget`, and `context-budget` handle it normally.
     - Continue with `judgeEachFile` (`gatesEngine.runAsync`) + `withWarnings(..., warnings)` + budgets.
  2. evaluateGateCheck (outer wrapper after withBaseline, strictWarningsAsk, forCodex, withPersonOverrides):
     - Inspect final JSON verdict. Only if verdict is NOT `decision === 'block'`,
       `permissionDecision === 'deny'`, or `permissionDecision === 'ask'`:
         * Iterate `edits = patchedEdits(input)`. For each edit where `resolveTddMode` is active
           (`!== 'off'`) and `classifyTargetPath(filePath, repoRoot) === 'test'`, call
           `recordTddTestEdit({ sessionId, repoRoot, filePath, env })`.
       (Test-file edits must record here because `auto-wire-hooks.js` `OBSERVE_TOOL_MATCHER` does not
       attach `PostToolUse` to `Edit`/`Write`; `Bash` test runs never record in `PreToolUse`.)

PostToolUse / PostToolUseFailure (observeToolResult in bin/cli.js)
  - Best-effort: call `tddGate.recordTddToolResult(input, { env })`:
     * Ignore `PostToolUseFailure` when the tool is an edit tool (a failed edit must not unlock).
     * Resolve `sessionId = resolveSessionKey(input, { env })`.
     * For `Bash`/`Shell`: track sequential `cd` / `git -C` / `--prefix` to resolve `repoRoot`;
       if `resolveTddMode({ repoRoot, env }) !== 'off'` and `isTestRunnerCommand(command)`,
       call `recordTddTestRun({ sessionId, repoRoot, command, env })` (runs for both
       `PostToolUse` and `PostToolUseFailure` so red tests satisfy TDD).
     * For edit tools (`Edit`/`Write`/`MultiEdit`/`NotebookEdit`/`apply_patch`) if a host invokes
       `PostToolUse`: expand via `patchedEdits` / `edits[]` and call `recordTddTestEdit` idempotently.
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

2. **Path Classification (`classifyTargetPath(filePath, repoRoot)`)**:
   - Convert `filePath` to a repo-relative POSIX path (`path.relative(repoRoot, absPath)` when inside `repoRoot`, else normalized path) **before** matching directory regexes, so a workspace under `/tmp/tests/project/` computes `src/app.js` (`'source'`), not `'test'`.
   - **Check `non-source` BEFORE `test`:**
     - Matches docs/config/metadata: `.md`, `.mdx`, `.txt`, `.rst`, `.adoc`, `.json`, `.yaml`, `.yml`, `.toml`, `.ini`, `.lock`, `.env*`, `.changeset/`, `.github/`, `.claude/`, `.cursor/`, `.thumbgate/`, `docs/`, `Dockerfile*`, `Makefile`, `LICENSE*`, and JS/TS tool configs matching `/\.(?:config|rc)\.(?:js|mjs|cjs|ts|mts|cts)$/i` (e.g. `jest.config.js`, `vitest.config.ts`).
     - Editing `tests/README.md` or `tests/fixtures/sample.json` classifies as `'non-source'` (allowed, does **not** unlock source edits).
   - **Check `test` next (must have a recognized code extension):**
     - Directory under repo root `(?:^|\/)(?:tests?|__tests__|spec|specs|e2e|integration)\/` with a recognized code extension, OR
     - Filename patterns: `\.(?:test|spec|e2e|integration)\.[a-z0-9]+$/i`, `_test\.(?:go|py|rs|rb|ts|js|mjs|cjs)$/i`, `(?:^|\/)test_[^/]+\.py$/i`, `(?:^|\/)[^/]+(?:Test|Tests|Spec)\.(?:java|kt|cs|swift)$/i`.
   - **Check `source`:**
     - Recognized code extensions (`.js`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.jsx`, `.py`, `.go`, `.rs`, `.java`, `.kt`, `.rb`, `.php`, `.c`, `.cc`, `.cpp`, `.h`, `.hpp`, `.cs`, `.swift`, `.sh`, `.bash`, `.zsh`, `.sql`) not classified as `non-source` or `test`. Other non-code assets (`.css`, `.svg`, `.png`) return `'non-source'`.
   - **`apply_patch` & `MultiEdit` rule:**
     - `evaluateTddPreToolUse` evaluates every target file in `edits` (expanding `MultiEdit` `toolInput.edits[]` items if `file_path` is nested per item).
     - If an unparseable `apply_patch` fallback has no extractable file path, `tdd-gate` fails open for that unparseable shape (leaving syntax/safety checks to `gatesEngine`).
     - Otherwise, if any edit in the call classifies as `'source'` and `(sessionId, repoRoot)` has neither a prior test edit nor a prior test run, the entire call is flagged/blocked—even if the same `apply_patch` also touches a test file (write or run the test first, then edit source).
     - In `warn` mode, deduplicate to at most one warning and one `recordWarnOnlyFire('tdd-gate')` increment per tool call.
   - **Tool & field canonicalization:** Extract `file_path || path || filePath || target_path || notebook_path`, normalizing edit tool aliases (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `WriteFile`, `edit_file`, `write_file`, `apply_patch`).

3. **Quote-Aware Test-Runner Command Detection (`isTestRunnerCommand(command)`)**:
   - Split shell commands using a single-pass quote- and escape-aware scanner: track `'...'`, `"..."`, `\` escapes outside single quotes, and nested `$(...)`/backticks so operators (`&&`, `||`, `;`, `|`, `\n`) *inside* quotes (e.g. `echo "status && npm test"`, `git commit -m "fix; pytest fails"`, `grep -E "jest|vitest" package.json`) are NEVER split into command segments.
   - Track `cd <dir>` sequentially across segments (resolving relative paths against the running `cwd`, starting from `input.cwd || process.cwd()`), plus `git -C <dir>` and `npm/pnpm --prefix <dir>`, so `cd repo-a && echo ok && cd ../repo-b && npm test` attributes the test run to `repo-b`.
   - Strip leading `cd <dir>`, `sudo`, `command`, `time`, `nohup`, `env VAR=val`, and POSIX inline assignments (`[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)`) before matching command-position runners (`npx`/`pnpx`/`bunx` optional):
     `node --test`, `npm test`, `npm t`, `npm run test(?::[\w:-]+)?`, `pnpm test`, `pnpm run test(?::[\w:-]+)?`, `yarn test`, `bun test`, `pytest`, `python3? -m (?:pytest|unittest)`, `vitest`, `jest`, `mocha`, `ava`, `cargo test`, `go test`, `rspec`, `phpunit`, `mvn test`, `gradle test`, `dotnet test`.

4. **State Storage, Locking & Repo/Session Isolation**:
   - Session ID resolved identically in `gate-check-core.js` and `observeToolResult()` via `resolveSessionKey(input, { env })`.
   - Repo root resolved per target edit path (or sequential `Bash` `cd`/`git -C`/`--prefix`, falling back to `input.cwd || process.cwd()`) by walking up to `.git` without spawning `git`, falling back to `path.dirname(absTargetPath)` for file edits outside any `.git` repo or resolved `cwd` for `Bash`.
   - State path: `env.THUMBGATE_TDD_STATE_PATH` or `path.join(stateDir, 'tdd-gate-state.json')` where `stateDir` resolves `THUMBGATE_STATE_DIR`, `XDG_STATE_HOME/thumbgate`, `CODEX_SANDBOX` (`os.tmpdir()/thumbgate`), or `HOME/.thumbgate`.
   - State JSON keyed by `${sessionId}::${repoRoot}` storing `{ testWrittenAt, testFile, testRunAt, testCommand, updatedAt }`, bounded to 100 entries (evicting oldest `updatedAt`).
   - Writes acquire an exclusive lockfile (`<statePath>.lock` via `O_CREAT | O_EXCL`) with a bounded 50ms retry budget (cleaning stale locks >5s old; best-effort skip on extreme contention so `THUMBGATE_HOOK_BUDGET_MS` is never exhausted) and write via temp-file + `renameSync`.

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
   - Update `installSkillPackRules(name, options = {})`: when `name === 'tdd-gate'` and `options.cwd` is supplied, call `require('./tdd-gate').enableTddGate({ cwd: options.cwd, mode: options.mode || 'block' })` (which normalizes `options.cwd` to `repoRoot` and writes `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json`) and return `{ ...result, tddGateEnabled: true, mode }`. If `options.cwd` is omitted for `'tdd-gate'`, return `{ ...result, tddGateEnabled: false, warning: 'Pass { cwd } or set THUMBGATE_TDD_GATE=1 to enable repo-scoped TDD enforcement.' }` without mutating `process.cwd()`.

6. **Self-Protection (`scripts/gates-engine.js`)**:
   - Do **not** add these paths to `LEARNED_RULE_STORE_FILE` (whose bare-filename check in `isSelfProtectConfigPath` would match `config/skill-packs/*.json`).
   - Instead, add explicit clauses to `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, and `isSelfProtectConfigPath`:
     - `.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json` (anchored to `.thumbgate/` so `config/skill-packs/*.json` remains writable by `registerSkillPack`).
     - `(?:^|\/)tdd-gate-state\.json(?:\.lock)?$` (target & `isSelfProtectConfigPath`) and `\btdd-gate-state\.json(?:\.lock)?(?![\w.-])` (command), protecting `XDG_STATE_HOME`, `CODEX_SANDBOX`, and custom `THUMBGATE_TDD_STATE_PATH` files just like `secret-approvals.json`.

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

*   **Self-protection bypass / state forgery:** An agent could try to edit `.thumbgate/skill-packs/tdd-gate.json` or `tdd-gate-state.json` directly because `.thumbgate/` and `.json` are normally `non-source`.
    *   *Mitigation:* Explicit clauses in `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, and `isSelfProtectConfigPath` (`scripts/gates-engine.js`) protect `.thumbgate/skill-packs/*.json` and `tdd-gate-state.json(.lock)` across all state dirs (`HOME`, `XDG_STATE_HOME`, `CODEX_SANDBOX`, `THUMBGATE_TDD_STATE_PATH`).
*   **Test-edit recording in `PreToolUse` vs `PostToolUse`:** Because `OBSERVE_TOOL_MATCHER` in `scripts/auto-wire-hooks.js` does not fire `PostToolUse` on `Edit`/`Write`, test-file edits record in `evaluateGateCheck` after `withBaseline`/`strictWarningsAsk`/`withPersonOverrides` confirm the verdict is not `block`/`deny`/`ask`. If a user manually rejects a host UI permission prompt on an allowed test edit, that test edit could still record.
    *   *Mitigation:* Recording runs only after all ThumbGate blocking/asking wrappers pass, and `Bash` test runs never record in `PreToolUse` (only in `PostToolUse`/`PostToolUseFailure`). `PostToolUseFailure` on edit tools is ignored.
*   **Target-scoped `Bash` test commands without `cd`:** Commands like `pytest /other/repo/tests/` run from `repo-a`'s `cwd` without `cd`, `git -C`, or `--prefix` resolve to `repo-a` in v1.
    *   *Mitigation:* Documented as a v1 scope boundary; sequential `cd`, `git -C`, and `--prefix` are resolved accurately.
*   **Hook timeout & shadow-mode precedence:** On hook timeout (>4000ms), `evaluateGateCheckBudgeted` delegates to `timeoutVerdictInner`, which only checks `evaluateBlockingFloor` (where `tdd-gate` is absent), so `tdd-gate` fails open on timeout unless strict `timeoutMustDeny` triggers. Under `THUMBGATE_GOVERNANCE_MODE=simulation|batch`, `tdd-gate` downgrades to `'warn'` unless `THUMBGATE_TDD_GATE=1` explicitly forces `'block'`.
*   **Session-long unlock & lock contention:** Once a test is written/run in `(session, repo)`, source edits in that session stay unlocked across commits (commit verification stays enforced by `sequence-guard.js`). Lock acquisition caps retries at 50ms and fails open on contention rather than risking `THUMBGATE_HOOK_BUDGET_MS` timeout.

## Non-Functional Requirements

*   **Performance & Latency:** Zero subprocess spawns inside `tdd-gate.js` (`fs.existsSync` directory walk + bounded JSON read/write with 50ms lock cap, <2ms typical).
*   **Security & Privacy:** Never records file contents or env vars in `tdd-gate-state.json`—only session key, repo root, timestamps, and relative test path / runner name.
*   **Rollout & Rollback:** Off by default unless opted in via env or repo pack install; instant rollback via `THUMBGATE_TDD_GATE=0`, `disableTddGate({ cwd })`, or `thumbgate unblock tdd-gate`.

## Files

Create or modify exactly these files:

1.  `scripts/tdd-gate.js` (Create): Core TDD state store, path/command classifiers, opt-in mode resolver, `evaluateTddPreToolUse`, `recordTddToolResult`, `recordTddTestEdit`, `enableTddGate`, and `disableTddGate`.
2.  `scripts/skill-packs.js` (Modify): Add `tdd-gate` to `BUILTIN_PACKS`, preserve `gateId` in `listSkillPacks()`, and wire `enableTddGate` in `installSkillPackRules` when `options.cwd` is supplied.
3.  `scripts/gates-engine.js` (Modify): Protect `.thumbgate/skill-packs/*.json` and `tdd-gate-state.json(.lock)` in `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, and `isSelfProtectConfigPath`.
4.  `scripts/gate-check-core.js` (Modify): Wire `tdd-gate` evaluation before `gatesEngine.runAsync` (covering `patchedEdits(input)` and `MultiEdit` `edits[]`, running `runHardFloor` first on blocks) and post-verdict test-edit recording inside `evaluateGateCheck`.
5.  `bin/cli.js` (Modify): Call `tdd-gate.recordTddToolResult(input)` inside `observeToolResult()` so `PostToolUse` and `PostToolUseFailure` test runs unlock source edits.
6.  `tests/tdd-gate.test.js` (Create): Unit and integration tests covering rule pack discovery/installation, path/command classification, quote-aware splitting, sequential `cd` repo resolution, blocking before test, red-test unblocking, session/repo isolation, warn/override/hotfix bypass, self-protection, `gate-check-core`, and `observeToolResult`.
7.  `.changeset/tg-13-tdd-gate-pack.md` (Create): Patch changeset for `thumbgate`.

## Detailed Implementation Plan

### 1. `scripts/tdd-gate.js` (Create)

- `resolveRepoRoot(targetPath, cwd)`: walks up from `path.dirname(targetPath)` (or `cwd`) looking for `.git` without spawning `git`, falling back to `path.dirname(absTargetPath)` for file edits or resolved `cwd` for `Bash`.
- `resolveBashRepoRoot(command, baseCwd)`: scans shell segments left-to-right tracking `cd <dir>`, `git -C <dir>`, and `--prefix <dir>` up to the test-runner segment, then calls `resolveRepoRoot(null, effectiveCwd)`.
- `classifyTargetPath(filePath, repoRoot)`: strips `repoRoot`, checks `non-source` (including `*.config.{js,ts,mjs,cjs}`) before `test` (requiring code extensions for test files), then `source`.
- `isTestRunnerCommand(command)`: quote/escape-aware scanner + wrapper/inline-env stripping matching command-position test runners.
- `resolveTddMode({ repoRoot, env, gatesEngine })`: follows exact precedence (`THUMBGATE_TDD_GATE=0|off` -> env/hard-block-opt-in/repo-marker -> governance simulation/batch downgrade -> `overriddenByOwner('tdd-gate')` downgrade).
- `enableTddGate({ cwd, mode = 'block' })` and `disableTddGate({ cwd })`: writes or removes `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json`.
- `evaluateTddPreToolUse({ toolName, toolInput, edits, cwd, sessionId, env, gatesEngine })`: evaluates canonicalized edit targets once per tool call; returns `{ ok: true, mode }` or `{ ok: false, mode, gate: 'tdd-gate', filePath, reason }`.
- `recordTddTestEdit({ sessionId, repoRoot, filePath, env })` & `recordTddTestRun({ sessionId, repoRoot, command, env })`: locked atomic JSON state updates keyed by `${sessionId}::${repoRoot}` (max 100 entries, 50ms lock budget).
- `recordTddToolResult(input, { env } = {})`: ignores `PostToolUseFailure` on edit tools; records `Bash` test runs on `PostToolUse`/`PostToolUseFailure` (and edit test writes on `PostToolUse` if invoked) when `resolveTddMode({ repoRoot, env }) !== 'off'`.

### 2. `scripts/skill-packs.js` (Modify)

- Add `tdd-gate` to `BUILTIN_PACKS` with `gateId: 'tdd-gate'`, `triggers`, `rules`, and `packTemplate`.
- Include `...(p.gateId ? { gateId: p.gateId } : {})` in `listSkillPacks()`.
- In `installSkillPackRules(name, options = {})`, when `name === 'tdd-gate'`, call `enableTddGate` if `options.cwd` is supplied, else return `{ ..., tddGateEnabled: false, warning }`.

### 3. `scripts/gates-engine.js` (Modify)

- Add explicit clauses for `.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json` and `tdd-gate-state\.json(?:\.lock)?` to `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, and `isSelfProtectConfigPath`.

### 4. `scripts/gate-check-core.js` (Modify)

- In `evaluateGateCheckInner`, after `THUMBGATE_HOTFIX_BYPASS === '1'` early exit and before `judgeEachFile` (`gatesEngine.runAsync`), evaluate `tddGate.evaluateTddPreToolUse` once across `patchedEdits(input)`.
  - If blocked (`verdict.mode === 'block'`): run `gatesEngine.runHardFloor(edit)` across edits first; if none fires, return `denyOutput('[GATE:tdd-gate] ' + verdict.reason)`.
  - If warned (`verdict.mode === 'warn'`): push warning onto `warnings` and call `gatesEngine.recordWarnOnlyFire('tdd-gate')` once.
- In `evaluateGateCheck` (outer wrapper), after `withPersonOverrides(...)`, if the final JSON verdict is neither `block`, `deny`, nor `ask`, iterate `patchedEdits(input)` and call `recordTddTestEdit` for `'test'` targets when `resolveTddMode` is active.

### 5. `bin/cli.js` (Modify)

- In `observeToolResult()`, add best-effort `try { require(path.join(PKG_ROOT, 'scripts', 'tdd-gate')).recordTddToolResult(input); } catch (_) { /* best-effort */ }`.

### 6. `tests/tdd-gate.test.js` (Create)

- Covers `BUILTIN_PACKS['tdd-gate']`, `listSkillPacks`, `getSkillPack`, `matchSkillPacks`, `installSkillPackRules('tdd-gate', { cwd })` (with and without `cwd`), `disableTddGate`, `classifyTargetPath`, `isTestRunnerCommand` (including quoted strings), `resolveBashRepoRoot`, `evaluateGateCheck` blocking/unblocking/cross-repo/cross-session isolation, `sequence-state.json` staying clean on blocked edits, `apply_patch` mixed-file blocking, `overriddenByOwner` + `THUMBGATE_HOTFIX_BYPASS`, self-protection on `.thumbgate/skill-packs/tdd-gate.json` and `tdd-gate-state.json`, and `observeToolResult` `PostToolUseFailure` red-test unlocking.

### Verification Plan

*   **Unit & Integration Tests:** `node --test tests/tdd-gate.test.js tests/metaclaw-features.test.js tests/gate-check-core.test.js` (`metaclaw-features.test.js` verifies `scripts/skill-packs.js` built-in pack invariants).
*   **Changeset Gate:** `node scripts/changeset-check.js --base origin/main` (verifies `.changeset/` entry for release-relevant `scripts/` and `bin/` edits).
*   **Design Review Gate:** `node scripts/design-review-gate.js check --base origin/main` (verifies `GO` stamp and review report integrity across protected gate paths).

--------------------------------------------------------------------------------

*Drafted with EGM*
