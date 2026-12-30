# Concepts Brief: TG-13 TDD Gate Built-In Rule Pack

- **Task:** `TG-13` (Superpowers idea 3: TDD gate as built-in rule pack)
- **Date:** 2026-12-28
- **Author:** Antigravity (Elephant session `919436ae-824d-40eb-a3ae-5a96ab9c46c1`)

## Problem

AI coding agents frequently jump straight to editing production source files without first writing a failing test or running the relevant test suite. Existing `scripts/sequence-guard.js` checks that tests pass *after* edits before `git commit` or merge, which catches unverified code too late—after source files have already been modified.

## Core Design Decisions (Assumptions Resolved from Repo)

1. **Built-in Rule Pack (`tdd-gate` in `scripts/skill-packs.js`)**:
   - Register `tdd-gate` inside `BUILTIN_PACKS` alongside `stripe-integration`, `railway-deploy`, `database-migration`, and `database-agent-safety` so `listSkillPacks()`, `getSkillPack('tdd-gate')`, `matchSkillPacks()`, and `installSkillPackRules('tdd-gate', { cwd })` discover and install it consistently.
2. **Pre-Action Enforcement Module (`scripts/tdd-gate.js`)**:
   - Pure classification of tool calls (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, and decomposed `apply_patch` edits) into `test`, `non-source` (docs/config/manifests/markdown), and `source` files.
   - Recognize test-runner `Bash` invocations (including failing red-phase test runs via `PostToolUse` / `PostToolUseFailure` in `observeToolResult`, as well as allowed test commands in `gate-check-core.js`).
   - Track `{ testWrittenAt, testFile, testRunAt, testCommand }` per `(sessionKey, repoKey)` in a small JSON state file under `THUMBGATE_STATE_DIR` / `~/.thumbgate/state/tdd-gate-state.json` (with bounded entry retention) so Project A / Session 1 state never leaks into Project B / Session 2.
3. **Opt-in Activation & Zero Regression**:
   - Inactive by default unless explicitly enabled via:
     - `THUMBGATE_TDD_GATE=1` (block) or `THUMBGATE_TDD_GATE=warn` (warn),
     - `THUMBGATE_HARD_BLOCK_GATES` containing `tdd-gate` (or `tdd-*`), or
     - Repo-local marker `.thumbgate/skill-packs/tdd-gate.json` created by `installSkillPackRules('tdd-gate', { cwd })` (or `enableTddGate({ cwd })`).
   - Explicit `THUMBGATE_TDD_GATE=0` / `off` or `thumbgate unblock tdd-gate` (`overriddenByOwner('tdd-gate')`) turns enforcement off/advisory cleanly.
   - `THUMBGATE_HOTFIX_BYPASS=1` skips it just like other non-catastrophic gates in `scripts/gate-check-core.js`.
4. **Integration Points**:
   - `scripts/gate-check-core.js`: Evaluate `tdd-gate` inside `evaluateGateCheckInner` (before `THUMBGATE_HOTFIX_BYPASS` returns? No—after `THUMBGATE_HOTFIX_BYPASS` so hotfix bypass still works!). Also decompose `apply_patch` via existing `patchedEdits(input)` or check each edited file path. When a `Bash` test command passes all gates, record the test run; when a test file edit is allowed, record the test write.
   - `bin/cli.js`: In `observeToolResult()`, call `recordTddToolResult(input)` best-effort so both `PostToolUse` and `PostToolUseFailure` (red tests!) satisfy the red-before-green prerequisite.
