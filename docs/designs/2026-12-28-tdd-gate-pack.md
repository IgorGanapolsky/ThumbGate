# TDD Gate Built-In Rule Pack (`TG-13`)

*   **Author:** Antigravity (`antigravity/tg-13-tdd-gate-pack`)
*   **Status:** Approved for Implementation
*   **Date:** 2026-12-28

--------------------------------------------------------------------------------

## Overview & Problem

`TG-13` implements Superpowers idea #3: a Test-Driven Development ("red before green") gate as a built-in rule pack. `scripts/sequence-guard.js` currently verifies tests only at `git commit` / merge time; nothing blocks an agent from editing production source files before writing or running a test first. Furthermore, red-phase TDD tests fail initially, so running a test runner (even on `PostToolUseFailure`) or writing a test file first must unlock subsequent source edits.

## Goals & Non-Goals

*   **Goals:** Register `tdd-gate` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) with `gateId: 'tdd-gate'`; block source edits (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`) when opted in via `THUMBGATE_TDD_GATE`, `THUMBGATE_HARD_BLOCK_GATES`, or `installSkillPackRules('tdd-gate', { cwd })` unless a test file edit or test runner run is recorded in `(session, repo)`; keep inactive by default; protect `.thumbgate/skill-packs/*.json` and per-session/custom state paths via `scripts/gates-engine.js`.
*   **Non-Goals:** No AST coverage parsing; no `Bash` redirection/heredoc edit gating (`>`, `sed -i`, `apply_patch <<`); no Cursor `cursor-pretool --shell-only` wiring in v1; no changes to `config/design-review-policy.json` or `scripts/design-review-gate.js`.

## Critical User Journeys & Technical Plan

1. **CUJ 1–4:** Opted-in source edit with no prior test edit/run returns `decision: 'block'` / `permissionDecision: 'deny'` (`[GATE:tdd-gate]`) without mutating `sequence-state.json`; writing a test file (`PreToolUse`) or running a test runner (`PostToolUse` / `PostToolUseFailure` in Claude Code or `PostToolUse` in Codex via `observeToolResult`) unlocks retrying the exact same source edit; `(session, repo)` isolation prevents cross-repo/session leaks; `THUMBGATE_TDD_GATE=warn`, `overriddenByOwner('tdd-gate')`, `withPersonOverrides`, `THUMBGATE_GOVERNANCE_MODE=simulation|batch` (unless explicit `THUMBGATE_TDD_GATE=1`), and `THUMBGATE_HOTFIX_BYPASS=1` allow/warn cleanly.
2. **Activation Precedence (`resolveTddMode`):** (1) `THUMBGATE_TDD_GATE=0|false|off` -> `'off'`; (2) `THUMBGATE_TDD_GATE=1|true|block|enforce` -> `'block'` (explicit override), `'warn'` -> `'warn'`, `THUMBGATE_HARD_BLOCK_GATES` matching `tdd-gate`/`tdd-*` -> `'block'`, `<repoRoot>/.thumbgate/skill-packs/tdd-gate.json` -> `mode` (malformed fails closed to `'block'`); (3) shadow downgrade (`simulation`/`batch`) unless explicit `1`; (4) `gatesEngine.overriddenByOwner('tdd-gate')` downgrades `'block'` to `'warn'`. Avoids `gateBlocks()` so global `THUMBGATE_STRICT_ENFORCEMENT=1` never enables TDD uninvited.
3. **Repo & Path Classification (`scripts/tdd-gate.js`):**
   - `canonicalPath(p)` resolves `fs.realpathSync` up to deepest existing ancestor (macOS `/tmp` vs `/private/tmp`).
   - `resolveRepoRoot(targetPath, cwd)` walks up ONLY for `.git` or `<dir>/.thumbgate/skill-packs/tdd-gate.json` (never bare `.thumbgate/`, and excluding `$HOME`), falling back to canonical `cwd` when target is inside `cwd`. Both `enableTddGate` (`{ mode, enabled: true, updatedAt }`, default `cwd = process.cwd()`) and `disableTddGate` normalize `repoRoot`.
   - `classifyTargetPath` strips `repoRoot` before directory checks; checks `non-source` before `test` (`docs/` & `.github/` exempt only for non-code/config extensions; `*.config.*`/`*.rc.*` exempt only at repo root or known test/build tool names; `.ipynb` intentionally `non-source`); checks test filenames (`*.test.*`, `*.spec.*`, `*_test.*` including `.exs`, `test_*.py`, `*Test.java`) and top-level/monorepo/`__tests__` code paths (`CODE_EXT`).
   - Quote/escape-aware `splitShellSegments` + `isTestRunnerCommand` (rejecting `--help`/`--version`/`--no-run`/`--list-tests`, stripping `env -i`/`env -u`/`timeout`/inline env vars, and stripping `--prefix`/`-C`/`--dir`/`--cwd` on `npm`/`pnpm`/`yarn`); `resolveBashRepoRoot` tracks sequential `cd` and runner flags (never carrying `git -C` across `&&`).
   - `recordTddToolResult` matches `/^(?:bash|shell)$/i`, rejects failed edit tools (`PostToolUseFailure` / `is_error`), interrupts, startup failures (`126`/`127`, `pytest` exit `4`, anchored shell/python/npm/yarn/`node --test`/`pytest` errors), and `&&`-chained pre-runner failures on `PostToolUseFailure`.
   - State sharded per session (`<stateDir>/tdd-gate/session-<safePrefix>-<hash12>.json`, or `THUMBGATE_TDD_STATE_PATH`), bounded to 100 repos, 50ms `Atomics.wait` lock with atomic `renameSync` fallback, and 14-day TTL pruning.
4. **Pipeline Wiring (`scripts/gate-check-core.js`, `scripts/gates-engine.js`, `scripts/skill-packs.js`, `bin/cli.js`):**
   - `patchedEdits(input)` expands `apply_patch` and groups `MultiEdit` `edits[]` per file preserving `tool_name: 'MultiEdit'` and `tool_input.edits`.
   - `evaluateGateCheckInner` calls `tddGate.evaluateTddPreToolUse` BEFORE `judgeEachFile`/`runAsync` so blocked edits never dirty `sequence-state.json`: on `'block'`, runs `gatesEngine.runHardFloor(edit)` first (`'deny'`/`'block'` preempts and calls `rememberDeniedCall`, `'ask'` does not), records `recordStat('tdd-gate', 'block', ...)` (never `rememberDeniedCall`), and runs fail-open `probe-storm-gate`; on `'warn'`, calls `recordWarnOnlyFire('tdd-gate')` and pushes to `warnings`.
   - `evaluateGateCheckBudgeted` passes `{ ...options, budgetState: { timedOut: false } }`; `evaluateGateCheck` calls `recordAllowedTestEdits` on the final non-`block`/`deny`/`ask` verdict only when `!budgetState.timedOut`.
   - `scripts/gates-engine.js` exports `rememberDeniedCall` and adds `buildSelfProtectConfigPatterns(env)` inside `isSelfProtectConfigPath` and `matchSelfProtectHardFloor` (strictly for `gate.id === 'self-protect-config'`), protecting `.thumbgate/skill-packs/*.json`, `.thumbgate/tdd-gate`, `tdd-gate/session-*.json`, state-dir wipes (`HOME`, `XDG_STATE_HOME`, `TMPDIR`, `THUMBGATE_STATE_DIR`, `THUMBGATE_TDD_STATE_PATH`), and custom env paths.

## Alternatives Considered

1. **Inside `scripts/sequence-guard.js`:** Rejected — repo-wide global dirty flag breaks `(session, repo)` isolation and runs inside `runAsyncCore`.
2. **Inside `scripts/gates-engine.js` `runAsyncCore`:** Rejected — `patchedEdits`, `security-baseline`, and `withPersonOverrides` live in `gate-check-core.js`.
3. **Advisory-only rule pack:** Rejected — fails TG-13's blocking requirement.
4. **Per-commit re-arming:** Rejected for v1 — overlaps `sequence-guard.js` and adds multi-file refactor friction.

## Risks & Mitigations

*   **Self-protection bypass:** Mitigated by `buildSelfProtectConfigPatterns()` and `LEARNED_RULE_STORE_DIR_ARG` (keeping bare `.thumbgate` optional subdir blocked).
*   **Host post-hook asymmetry:** Claude Code `observeToolResult` unlocks `PostToolUse` + `PostToolUseFailure`; Codex unlocks `PostToolUse` passing runs; `PreToolUse` test-file edits unlock across all `gate-check` hosts (Cursor `--shell-only` excluded in v1).
*   **Target-scoped runner without `cd`/`--prefix` & lock/timeout limits:** Documented v1 boundary (`pytest /other/repo/tests/` from `repo-a` unlocks `repo-a`); `timeoutVerdict` fails open and never calls `recordAllowedTestEdits`; 50ms lock contention falls back to atomic `renameSync`.

## Files

1. `scripts/tdd-gate.js` (Create)
2. `scripts/skill-packs.js` (Modify)
3. `scripts/gates-engine.js` (Modify)
4. `scripts/gate-check-core.js` (Modify)
5. `bin/cli.js` (Modify)
6. `tests/tdd-gate.test.js` (Create)
7. `.changeset/tg-13-tdd-gate-pack.md` (Create)

## Verification Plan

`node --test tests/tdd-gate.test.js tests/metaclaw-features.test.js tests/skill-progressive-disclosure.test.js tests/gates-engine.test.js`, `node scripts/changeset-check.js --base=origin/main`, `node scripts/design-review-gate.js check --base origin/main`, and `node scripts/pr-size-check.js --base origin/main --head HEAD`.

--------------------------------------------------------------------------------

*Drafted with EGM*
