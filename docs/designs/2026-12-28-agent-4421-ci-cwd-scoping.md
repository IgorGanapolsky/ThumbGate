# Scoped CWD Resolution for Blocking Floor and Auto-Promoted Gates (`AGENT-4421`)

*   **Author:** Antigravity (Autonomous CTO Lane)
*   **Status:** Proposed
*   **Date:** 2026-12-28

--------------------------------------------------------------------------------

## Overview

`main` CI on `IgorGanapolsky/ThumbGate` has been red in shard 1 (`CI suite`) since `#7006` (`78decf6eb`) and `#7011` (`23e606b29`) due to two independent `cwd`-scoping defects in `scripts/gates-engine.js` and `scripts/auto-promote-gates.js`:

1. `tests/cursor-gate-budget.test.js:165` (`a project fsmonitor hook that hangs does not stall the floor`, part of `npm run test:cursor-wiring`) timed out `FLOOR_DEADLINE_MS` (`2000ms`) in the `--floor` fallback child process of `cursor-shell-gate.js` because `evaluateBlockingFloor()` resolved affected files against `process.cwd()` (the 4,761-file `ThumbGate` checkout) instead of `input.cwd` (the 1-file fixture repository), and recomputed `extractAffectedFiles()` repeatedly across hard-floor sub-checks. Because scanning the large parent checkout ran `git diff` / `git ls-files` multiple times without a fast isolated `cwd`, each invocation blew through `FLOOR_DEADLINE_MS` even before hitting `repo`'s slow `core.fsmonitor` fast-fail. When properly scoped to the 1-file fixture `repo`, only the fixture's `core.fsmonitor` hook stalls (`git` subprocess bounded by `FLOOR_GIT_ENV`), completing well under `2000ms` locally and in CI.
2. `tests/adr-check.test.js:215` (`a learned rule past the free cap gets the same verdict as the hook on this install`) checks that `thumbgate adr-check` (which translates architecture decision record prohibitions into test tool calls) produces the same decision as the live `thumbgate gate-check` PreToolUse hook for a 4th learned rule (`mysql`). On `main` pushes—where GitHub Actions populates `THUMBGATE_API_KEY`, enabling Pro tier's unlimited learned rules beyond Free tier's 3-rule cap—the test failed with `hook said no check, adr-check said warn`. `loadGatesConfig()` called `getAutoGatesPath(options)` in `scripts/auto-promote-gates.js` without propagating `options.cwd`, causing `resolveFeedbackDir()` to fall back to `env.PWD` (the parent checkout when `.thumbgate/feedback-log.jsonl` existed from earlier shard-1 tests) instead of the fixture's `cwd`.

## The Problem

1. **Unscoped and untrusted blocking-floor / full-engine `cwd` propagation:** Hook callers supply the verified working directory on top-level `input.cwd` (or `input.workspace_roots[0]` in Cursor hooks), while `tool_input.cwd` is usually unset or attacker/agent-supplied inside the tool payload. Previously:
   - `extractAffectedFiles(toolName, toolInput)` in `scripts/gates-engine.js` took no `options.cwd`, so `resolveRepoRoot(toolInput)` and `effectiveCommandCwd(command, toolInput)` defaulted to `process.cwd()`.
   - `gateExecution()` gave `toolInput.cwd` priority ahead of `options.cwd`, creating a trust inversion if an agent supplied `tool_input.cwd = '/tmp/other'` while the hook ran in `input.cwd`.
   - `evaluateBlockingFloor()` invoked `evaluateUnconditionalHardFloor()` (which delegates via `evaluateUnconditionalHardFloorRaw()` -> `evaluateSelfProtectHardFloor()`, the unconditional hard-block layer) and `evaluateDeclarativeBlocks()` (declarative gate rules) as well as `matchGate()`, `evaluateCatastrophicDeclarativeGate()`, `evaluateStatefulHelperBypassGate()`, `isBreakGlassSettingsRecoveryAction()`, `evaluateMemoryGuard()`, and `isSafeSecretStorageWrite()`, causing redundant `extractAffectedFiles()` calls and `process.cwd()` fallbacks on both the floor and full paths.
   - `resolveRepoRoot()` fell back to `process.cwd()` even when an explicit, existing non-git `cwd` (such as a temporary non-git folder) was supplied.
2. **Split-brain resolution and stale `env.PWD` in `auto-promote-gates.js`:** `getAutoGatesPath(options)` in `scripts/auto-promote-gates.js` previously bypassed `getFeedbackLogPath(options)` when `options.cwd` was added, risked splitting reads (`auto-promoted-gates.json`) from writes (`feedback-log.jsonl`) under `THUMBGATE_FEEDBACK_DIR` or `.claude/memory/feedback/`, and lacked a top-priority `tenantDataScope()` check (which could throw inside `loadGatesConfig()`, whose `try/catch` in `evaluateGatesAsyncInner`/`evaluateGatesInner` returns `null` and fails open!).

## Goals

*   Define one trust-ordered `effectiveCallCwd(input, options)` helper prioritizing `options.cwd || input.cwd || input.workspace_roots?.[0]`, where verified host/hook `options.cwd` always beats untrusted `toolInput.cwd` in `gateExecution()`, `extractAffectedFiles()`, and `resolveRepoRoot()`.
*   Propagate `effectiveCwd` cleanly through `evaluateBlockingFloor`, `evaluateUnconditionalHardFloor`, `evaluateUnconditionalHardFloorRaw`, `evaluateSelfProtectHardFloor`, `matchSelfProtectHardFloor`, `evaluateDeclarativeBlocks`, `evaluateCatastrophicDeclarativeGate`, `matchGate`, `evaluateStatefulHelperBypassGate`, `isBreakGlassSettingsRecoveryAction`, `evaluateMemoryGuard`, `isSafeSecretStorageWrite`, `runAsyncCore`, and `runCore` in `scripts/gates-engine.js`.
*   Compute `affected = options.affected || extractAffectedFiles(...)` explicitly once up front in `evaluateBlockingFloor` and once before `earlyCatastrophicGate` in `evaluateGatesAsyncInner`/`evaluateGatesInner` (no side-effect mutation of `options._floorState`), passing it immutably to all sub-checks without mutating `toolInput`.
*   Prevent `resolveRepoRoot()` from falling back to `process.cwd()` when an explicit, existing directory `cwd` / `repoPath` is provided.
*   Share one ordered `resolveAutoStoreDir(options)` helper between `getFeedbackLogPath(options)` and `getAutoGatesPath(options)` in `scripts/auto-promote-gates.js`: (1) `tenantDataScope()`, (2) `options.feedbackDir`, (3) `THUMBGATE_FEEDBACK_DIR`, (4) `<baseCwd>/.thumbgate/feedback-log.jsonl` or `<baseCwd>/.claude/memory/feedback/feedback-log.jsonl`, (5) when `options.cwd` is set, `resolveFeedbackDir(options)` if `feedback-log.jsonl` or `auto-promoted-gates.json` exists there (beating stale `env.PWD`), else `<baseCwd>/.thumbgate`; (6) when `options.cwd` is omitted, `resolveFeedbackDir()` if `feedback-log.jsonl` exists there, else `localDir`.

## Non-Goals

*   Modifying `FLOOR_DEADLINE_MS` or any Cursor/Claude hook timeout thresholds.
*   Changing `scripts/feedback-paths.js` `resolveProjectDir()` global `[env.PWD, process.cwd()]` precedence when `options.cwd` is omitted.
*   Changing entitlement checks or Free/Pro tier rule limits in `scripts/rate-limiter.js`.

## Critical User Journeys (CUJs)

### CUJ 1: Cursor `beforeShellExecution` / Claude `PreToolUse` blocking floor in a scoped git repo

*   **Given**: A hook payload `{ tool_name: 'Bash', tool_input: { command: 'git add . && git commit -m x' }, cwd: repo }` where `repo` is a 1-file fixture repository with `core.fsmonitor` configured and `process.cwd()` is the full 4,761-file `ThumbGate` repository.
*   **When**: `evaluateBlockingFloor(rawInput, options)` runs directly or via `cursor-shell-gate.js --floor` (`FLOOR_DEADLINE_MS = 2000ms`).
*   **Then**: `evaluateBlockingFloor` resolves `effectiveCwd = effectiveCallCwd(input, options)` (`repo`), computes `extractAffectedFiles` once against `repo` without scanning `ThumbGate`, passes `affected` to `evaluateUnconditionalHardFloor` and `evaluateDeclarativeBlocks`, and finishes well under `2000ms`.

### CUJ 2: Learned rules loaded during `gate-check` in a project without `feedback-log.jsonl`

*   **Given**: A repository `dir` with `dir/.thumbgate/auto-promoted-gates.json` (4+ rules) and Pro entitlement via `THUMBGATE_API_KEY`, invoked as a child process from another checkout whose `env.PWD` contains `.thumbgate/feedback-log.jsonl`.
*   **When**: `bin/cli.js gate-check` (`runAsyncCore` -> `evaluateGatesAsync` -> `loadGatesConfig`) and `thumbgate adr-check` both evaluate `mysql`.
*   **Then**: Both load `dir/.thumbgate/auto-promoted-gates.json` via `getAutoGatesPath({ cwd: dir })` (ignoring stale `env.PWD`) and return identical verdicts (`warn`).

## Technical Plan (Architecture)

```text
PreToolUse / Cursor --floor payload (effectiveCwd = options.cwd || input.cwd || input.workspace_roots?.[0])
  ├── Blocking Floor (scripts/gates-engine.js)
  │     evaluateBlockingFloor(rawInput, options)
  │       └─ floorAffected = options.affected || extractAffectedFiles(toolName, toolInput, { cwd: effectiveCwd })
  │            ├─ evaluateUnconditionalHardFloor(input, { ...options, cwd: effectiveCwd, affected: floorAffected })
  │            └─ evaluateDeclarativeBlocks(input, { ...options, cwd: effectiveCwd, affected: floorAffected })
  │                 └─ matchGate(..., { ...execution, affected, governanceState, constraints })
  └── Full Engine (scripts/gates-engine.js -> scripts/auto-promote-gates.js)
        runAsyncCore / runCore(rawInput, runOptions)
          └─ evaluateGatesAsync / evaluateGates(..., { cwd: callCwd })
               └─ gateExecution(toolInput, options) [options.cwd beats toolInput.cwd]
                    ├─ sharedAffected = extractAffectedFiles(toolName, toolInput, execution)
                    │    └─ evaluateCatastrophicDeclarativeGate(..., executionWithAffected)
                    └─ loadGatesConfig(..., execution)
                         └─ getAutoGatesPath(options) / getFeedbackLogPath(options)
                              └─ resolveAutoStoreDir(options) [tenantDataScope -> feedbackDir -> THUMBGATE_FEEDBACK_DIR -> cwd store -> fallback]
```

## Alternatives Considered

### Alternative A: Clear `env.PWD` only inside `tests/adr-check.test.js`

*   **Pros**: Fewer production code edits.
*   **Cons**: Leaves the real bug in `getAutoGatesPath()` / `extractAffectedFiles()` unfixed whenever an agent spawns a hook in a different `cwd` from a shell whose `PWD` contains `.thumbgate/feedback-log.jsonl`.
*   **Reason for Rejection**: Fixing the root resolution path in production ensures real-world agent cross-repo invocations behave consistently with `adr-check`.

### Alternative B: Change `resolveProjectDir()` to ignore `env.PWD` globally

*   **Pros**: Eliminates `env.PWD` everywhere at once.
*   **Cons**: Risks breaking CLI/symlink callers covered by existing `feedback-paths` expectations when `options.cwd` is omitted.
*   **Reason for Rejection**: Keeping `resolveAutoStoreDir(options)` scoped in `scripts/auto-promote-gates.js` preserves `resolveProjectDir()` behavior for callers that omit `options.cwd`.

## Risks, Limits & Mitigations

*   **Fail-open risk under tenant scope in `loadGatesConfig()`**: `evaluateGatesAsyncInner` and `evaluateGatesInner` catch errors from `loadGatesConfig()` and return `null` (fail-open). If `getAutoGatesPath(options)` let `options.cwd` override `tenantDataScope()`, `assertScopedDataPath()` would throw and silently disable declarative gates. **Mitigation**: `resolveAutoStoreDir()` checks `tenantDataScope()` first (before `options.feedbackDir`, `THUMBGATE_FEEDBACK_DIR`, and `options.cwd`), matching `getFeedbackLogPath()`.
*   **Untrusted `toolInput.cwd` trust boundary**: Tool arguments can carry arbitrary `tool_input.cwd` values. Giving `toolInput.cwd` precedence over host-verified `options.cwd` (`input.cwd`) would let an agent spoof `projectKey`, `repoRootHash`, `auto-promoted-gates.json`, and `affected` files. **Mitigation**: `effectiveCallCwd`, `gateExecution`, `extractAffectedFiles`, and `resolveRepoRoot` always prefer verified `options.cwd` over `toolInput.cwd`.
*   **Explicit non-git `cwd` fallback**: When an explicit existing directory (`options.cwd`, `toolInput.cwd`, or `toolInput.repoPath`) is not inside a git repo, falling back to `process.cwd()` silently widens checks to the parent checkout. **Mitigation**: `resolveRepoRoot()` suppresses the `process.cwd()` fallback whenever an explicit existing directory is supplied.
*   **Isolated `HOME` in `auto-promote-gates.test.js`**: On developer machines with an active `~/.thumbgate/license.json` or `~/.config/thumbgate/dev.json`, Free-vs-Pro downgrade subtests inherit the local Pro license unless `HOME` is isolated (`HOME=$(mktemp -d)`). CI runners start with an empty `HOME`.

## Files

*   `scripts/gates-engine.js`: add `effectiveCallCwd()`, enforce `options.cwd > toolInput.cwd` precedence in `gateExecution`, `resolveRepoRoot`, and non-mutating `extractAffectedFiles`, prevent `process.cwd()` fallback for explicit existing non-git directories, precompute `affected` once up front in `evaluateBlockingFloor` and `evaluateGates*Inner` (including `evaluateCatastrophicDeclarativeGate`), and thread `cwd` / `affected` into `matchGate`, `evaluateDeclarativeBlocks`, `evaluateSelfProtectHardFloor`, `recordHelperScriptWrite`, `evaluateStatefulHelperBypassGate`, `isBreakGlassSettingsRecoveryAction`, `evaluateMemoryGuard`, `isSafeSecretStorageWrite` calls, `runAsyncCore`, and `runCore`.
*   `scripts/auto-promote-gates.js`: add unified `resolveAutoStoreDir(options)` shared by `getFeedbackLogPath(options)` and `getAutoGatesPath(options)` enforcing `tenantDataScope()` -> `options.feedbackDir` -> `THUMBGATE_FEEDBACK_DIR` -> local/scoped `options.cwd` -> fallback.
*   `tests/cursor-gate-budget.test.js`: add regression test asserting `evaluateBlockingFloor` uses top-level `input.cwd` when `tool_input` omits `cwd`.
*   `tests/auto-promote-gates.test.js`: add regression tests asserting `getAutoGatesPath({ cwd })` beats unrelated `env.PWD` and still honors `THUMBGATE_FEEDBACK_DIR`.
*   `.changeset/agent-4421-main-ci-red.md`: patch changeset entry for the runtime scoping fix.

## Detailed Implementation Plan

1. Add `effectiveCallCwd(input, options)` and update `gateExecution`, `resolveRepoRoot`, and non-mutating `extractAffectedFiles` in `scripts/gates-engine.js` so `options.cwd` always beats `toolInput.cwd` and explicit existing non-git paths do not widen to `process.cwd()`.
2. Update `evaluateBlockingFloor` to precompute `floorAffected` explicitly once using `effectiveCwd` (removing `_floorState` mutation) and forward `{ ...options, cwd: effectiveCwd, affected: floorAffected }` into `evaluateUnconditionalHardFloor` and `evaluateDeclarativeBlocks`.
3. Update `evaluateGatesAsyncInner` and `evaluateGatesInner` to compute `sharedAffected` before `earlyCatastrophicGate`, thread `executionWithAffected` into both `evaluateCatastrophicDeclarativeGate` calls, `isBreakGlassSettingsRecoveryAction`, `evaluateMemoryGuard`, and the declarative loop, update `matchGate` (`options.affected || extractAffectedFiles(toolName, toolInput, options)`), pass `execution.cwd || process.cwd()` to `isSafeSecretStorageWrite`, and forward `callCwd` in `runAsyncCore` and `runCore`.
4. Implement unified `resolveAutoStoreDir(options = {})` in `scripts/auto-promote-gates.js` shared by `getFeedbackLogPath(options)` and `getAutoGatesPath(options)`.
5. Add focused unit regression tests in `tests/cursor-gate-budget.test.js` and `tests/auto-promote-gates.test.js`, run `npm run test:cursor-wiring`, `node --test tests/adr-check.test.js`, `node --test tests/gates-engine.test.js`, isolated-`HOME` `tests/auto-promote-gates.test.js`, `node scripts/ci-test-shards.js check --of 3`, and `npm run changeset:check`.

<!-- design-review
verdict: GO
doc_sha256: acd38fb3f6c737f94207a28808af23145ff0d52d249ffd5e7de931c35e627149
author_run: e6317f7b-0969-4460-9d9a-15f5f00fa9f4
stamped_at: 2026-12-28T12:18:03Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-28-agent-4421-ci-cwd-scoping/comprehension.md
report_sha256 comprehension: 1cbb6b868feb370e57751b474bbf315af22ec86aa5bdb886d3204b25bb457c49
review adversarial: docs/designs/reviews/2026-12-28-agent-4421-ci-cwd-scoping/adversarial.md
report_sha256 adversarial: 231b694fdf3f2aa9769087ed4fe74925d14452a987cdf764286ea10d8f04f458
review readiness: docs/designs/reviews/2026-12-28-agent-4421-ci-cwd-scoping/readiness.md
report_sha256 readiness: 4ead2cd865c574ef15d93f92bbc840a07fdb17deebf51ff454d4815936dcfb30
-->
