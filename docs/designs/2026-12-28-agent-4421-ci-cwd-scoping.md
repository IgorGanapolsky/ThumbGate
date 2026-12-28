# Scoped CWD Resolution for Blocking Floor and Auto-Promoted Gates (`AGENT-4421`)

*   **Author:** Antigravity (Autonomous CTO Lane)
*   **Status:** Proposed
*   **Date:** 2026-12-28

--------------------------------------------------------------------------------

## Overview

`main` CI on `IgorGanapolsky/ThumbGate` has been red in shard 1 (`CI suite`) since `#7006` (`78decf6eb`) and `#7011` (`23e606b29`) due to two independent `cwd`-scoping defects in `scripts/gates-engine.js` and `scripts/auto-promote-gates.js`:

1. `tests/cursor-gate-budget.test.js:165` (`a project fsmonitor hook that hangs does not stall the floor`) timed out `FLOOR_DEADLINE_MS` (`2000ms`) because `evaluateBlockingFloor()` resolved affected files against `process.cwd()` (the full `ThumbGate` repository) instead of `input.cwd` (the 1-file fixture repository), and recomputed `extractAffectedFiles()` repeatedly across hard-floor sub-checks.
2. `tests/adr-check.test.js:215` (`a learned rule past the free cap gets the same verdict as the hook on this install`) failed on `main` pushes (`hook said no check, adr-check said warn`) because `loadGatesConfig()` called `getAutoGatesPath(options)` without propagating `options.cwd`, causing `resolveFeedbackDir()` to fall back to `env.PWD` (the parent checkout when `.thumbgate/feedback-log.jsonl` exists) instead of the fixture's `cwd`.

## The Problem

1. **Unscoped blocking-floor file discovery:** Hook callers supply the working directory on top-level `input.cwd`, while `tool_input.cwd` is usually unset. `extractAffectedFiles(toolName, toolInput)` in `scripts/gates-engine.js` took no `options.cwd`, so `resolveRepoRoot(toolInput)` and `effectiveCommandCwd(command, toolInput)` defaulted to `process.cwd()`. Furthermore, `evaluateBlockingFloor` invoked `evaluateUnconditionalHardFloor` -> `evaluateSelfProtectHardFloor`, `evaluateDeclarativeBlocks`, and `matchGate` -> `matchSelfProtectHardFloor`, each calling `extractAffectedFiles()` redundantly.
2. **Stale `env.PWD` masking in `getAutoGatesPath`:** `gateExecution(toolInput, options)` did not forward the effective `cwd` in its return object, and `getAutoGatesPath(options)` in `scripts/auto-promote-gates.js` only passed `options` to `resolveFeedbackDir(options)` when `options.feedbackDir` was set, otherwise calling `getFeedbackLogPath()` -> `resolveFeedbackDir()` with no options. When `process.env.PWD` pointed to a checkout containing `.thumbgate/feedback-log.jsonl` and the hook ran in a temp fixture containing only `auto-promoted-gates.json`, `gate-check` read from `env.PWD` while `adr-check` passed `THUMBGATE_FEEDBACK_DIR`. On PRs (`THUMBGATE_API_KEY=''`), Free tier capped rules to 3 so both returned `no check`; on `main` (`THUMBGATE_API_KEY` set), `adr-check` returned `warn` while `gate-check` missed the fixture rules.

## Goals

*   Propagate top-level `input.cwd` (`options.cwd`) cleanly through `evaluateBlockingFloor`, `evaluateUnconditionalHardFloorRaw`, `evaluateSelfProtectHardFloor`, `matchSelfProtectHardFloor`, `matchGate`, `evaluateDeclarativeBlocks`, `runAsyncCore`, and `runCore` in `scripts/gates-engine.js`.
*   Compute `affected` (`extractAffectedFiles`) once and reuse it across blocking-floor sub-checks.
*   Forward `cwd` in `gateExecution()` and teach `getFeedbackLogPath(options)` and `getAutoGatesPath(options)` in `scripts/auto-promote-gates.js` to honor `options.cwd` so injected `cwd` beats stale `env.PWD`.
*   Preserve all existing hard-block and entitlement semantics without weakening tests or deadlines.

## Non-Goals

*   Modifying `FLOOR_DEADLINE_MS` or any Cursor/Claude hook timeout thresholds.
*   Changing `resolveProjectDir()` global `[env.PWD, process.cwd()]` precedence for callers that omit `cwd`.
*   Changing entitlement checks or tier caps in `scripts/rate-limiter.js`.

## Critical User Journeys (CUJs)

### CUJ 1: Cursor `beforeShellExecution` / Claude `PreToolUse` blocking floor in a scoped git repo

*   **Given**: A hook payload `{ tool_name: 'Bash', tool_input: { command: 'git add . && git commit -m x' }, cwd: repo }` where `repo` has a slow `core.fsmonitor` hook and `process.cwd()` is a larger parent repository.
*   **When**: `evaluateBlockingFloor(rawInput, options)` runs inside `--floor` (`FLOOR_DEADLINE_MS = 2000ms`).
*   **Then**: `extractAffectedFiles` inspects `repo` using `options.cwd`, computes `affected` once per `evaluateBlockingFloor` invocation, stays well below `2000ms`, and does not time out.

### CUJ 2: Learned rules loaded during `gate-check` in a project without `feedback-log.jsonl`

*   **Given**: A repository `dir` with `dir/.thumbgate/auto-promoted-gates.json` (4+ rules) and Pro entitlement via `THUMBGATE_API_KEY`, invoked as a child process from another checkout whose `env.PWD` contains `.thumbgate/feedback-log.jsonl`.
*   **When**: `bin/cli.js gate-check` (`runAsyncCore` -> `evaluateGatesAsync` -> `loadGatesConfig`) and `thumbgate adr-check` both evaluate `mysql`.
*   **Then**: Both load `dir/.thumbgate/auto-promoted-gates.json` via `getAutoGatesPath({ cwd: dir })` and return identical verdicts (`warn`).

## Technical Plan (Architecture)

```text
PreToolUse / Cursor --floor payload (input.cwd = dir)
  ├── Blocking Floor (scripts/gates-engine.js)
  │     evaluateBlockingFloor(input, { cwd: input.cwd })
  │       └─ affected = extractAffectedFiles(toolName, toolInput, { cwd })   [once]
  │            ├─ evaluateUnconditionalHardFloor(input, { cwd, affected })
  │            ├─ evaluateDeclarativeBlocks(..., { cwd, affected })
  │            └─ matchGate(..., { cwd, affected })
  │                 └─ matchSelfProtectHardFloor(..., affected)
  └── Full Engine (scripts/gates-engine.js -> scripts/auto-promote-gates.js)
        runAsyncCore / runCore(..., { cwd: input.cwd })
          └─ gateExecution(toolInput, options) -> preserves cwd in execution
               └─ loadGatesConfig(..., execution)
                    └─ getAutoGatesPath(options) -> resolveFeedbackDir(options) when cwd/feedbackDir set
```

## Alternatives Considered

### Alternative A: Clear `env.PWD` only inside `tests/adr-check.test.js`

*   **Pros**: Fewer production code edits.
*   **Cons**: Leaves the real bug in `getAutoGatesPath()` / `extractAffectedFiles()` unfixed whenever an agent spawns a hook in a different `cwd` from a shell whose `PWD` contains `.thumbgate/feedback-log.jsonl`.
*   **Reason for Rejection**: Fixing the root resolution path in production ensures real-world agent cross-repo invocations behave consistently with `adr-check`.

### Alternative B: Change `resolveProjectDir()` to ignore `env.PWD` globally

*   **Pros**: Eliminates `env.PWD` everywhere at once.
*   **Cons**: Risks breaking CLI/symlink callers covered by existing `feedback-paths` expectations when `options.cwd` is omitted.
*   **Reason for Rejection**: Scoping `options.cwd` in `getAutoGatesPath` / `getFeedbackLogPath` and `gates-engine.js` is localized and preserves `resolveProjectDir()` behavior for callers that intentionally rely on `env.PWD`.

## Files

*   `scripts/gates-engine.js`: propagate `options.cwd` (`input.cwd`) and memoized `affected` across `gateExecution`, `extractAffectedFiles`, `evaluateSelfProtectHardFloor`, `matchSelfProtectHardFloor`, `evaluateUnconditionalHardFloorRaw`, `evaluateDeclarativeBlocks`, `matchGate`, `evaluateBlockingFloor`, `runAsyncCore`, and `runCore`.
*   `scripts/auto-promote-gates.js`: accept `options = {}` in `getFeedbackLogPath` and pass `options` to `resolveFeedbackDir(options)` in `getAutoGatesPath` whenever `options.feedbackDir || options.cwd` is set.
*   `tests/cursor-gate-budget.test.js`: add unit regression test asserting `evaluateBlockingFloor` uses top-level `input.cwd` when `tool_input` omits `cwd`.
*   `tests/auto-promote-gates.test.js`: add unit regression test asserting `getAutoGatesPath({ cwd })` beats an unrelated `PWD` containing a feedback log.
*   `.changeset/agent-4421-main-ci-red.md`: patch changeset entry for the runtime scoping fix.

## Detailed Implementation Plan

1. Update `gateExecution` in `scripts/gates-engine.js` to include `cwd` in the returned execution metadata so `loadGatesConfig` receives `options.cwd`.
2. Update `extractAffectedFiles(toolName, toolInput = {}, options = {})` in `scripts/gates-engine.js` to inject `options.cwd` when `toolInput.cwd` is unset, and thread cached `affected` + `cwd` through `evaluateBlockingFloor`, `evaluateUnconditionalHardFloorRaw`, `evaluateSelfProtectHardFloor`, `matchSelfProtectHardFloor`, `evaluateDeclarativeBlocks`, `matchGate`, `runAsyncCore`, and `runCore`.
3. Update `getFeedbackLogPath(options = {})` and `getAutoGatesPath(options = {})` in `scripts/auto-promote-gates.js` to honor `options.cwd` and `options.feedbackDir` before falling back to `process.cwd()` / `resolveFeedbackDir()`.
4. Add targeted regression tests in `tests/cursor-gate-budget.test.js` and `tests/auto-promote-gates.test.js`, plus `.changeset/agent-4421-main-ci-red.md`.
5. Verify locally with `npm run test:cursor-wiring`, `node --test tests/adr-check.test.js`, `node --test tests/auto-promote-gates.test.js` (under isolated `HOME`), `node scripts/ci-test-shards.js check --of 3`, and `npm run changeset:check`.
