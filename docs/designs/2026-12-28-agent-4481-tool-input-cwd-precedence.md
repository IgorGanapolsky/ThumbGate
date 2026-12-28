# Design Doc: Restore `tool_input.cwd` Precedence Over Session `options.cwd` ([AGENT-4481](https://linear.app/igorganapolsky/issue/AGENT-4481))

## Problem

[PR #7060](https://github.com/IgorGanapolsky/ThumbGate/pull/7060) (`9d916a198`) fixed timeouts and path-resolution drift in `evaluateBlockingFloor`, `evaluateGates*`, and `getAutoGatesPath` when hook callers pass only top-level `input.cwd` (`options.cwd`) and omit `tool_input.cwd`. (Without `input.cwd` fallback, `resolveRepoRoot` walked `process.cwd()` — on CI, the 4,761-file `ThumbGate` checkout rather than a small fixture repo whose `core.fsmonitor` git config hung `tests/cursor-gate-budget.test.js:165`, and `tests/adr-check.test.js:215` hit `env.PWD` instead of fixture feedback rules.)

However, #7060 placed session `options.cwd` ahead of per-call `tool_input.cwd` across `scripts/gates-engine.js`. When an agent session runs inside `repoA` (`input.cwd` -> `options.cwd`) and issues a tool call targeting a different folder `repoB` (`tool_input.cwd = repoB`), ThumbGate evaluated `repoA` instead of `repoB`:
- Unscoped `git add . && git commit -m x` in dirty `repoB` saw clean `repoA` (`affectedFiles = []`) and bypassed `task-scope-required`.
- Bare `git push` in `repoB` (checked out on `main`) checked `HEAD` in `repoA` (on a feature branch) and missed `protected-branch-push`.
- `evaluateSecretGuard` (`scanHookInput` / `scanStagedForCommit`), `canonicalizeHookInput`, `isSafeSecretStorageWrite`, relative `git -C` push targets, PR-thread checks, and lesson/feedback context helpers also read `input.cwd` or `process.cwd()` instead of resolving against `tool_input.cwd`.

## Goals & Non-Goals

**Goals**
1. Ensure per-call `tool_input.cwd` always beats session `options.cwd` (and relative `tool_input.cwd` resolves against `sessionCwd` when present) via one shared helper `resolveToolCallCwd(toolInput, options)`.
2. Preserve #7060's fix: when `tool_input.cwd` is omitted or whitespace-only, `effectiveCallCwd(input, options)` (`options.cwd || input.cwd || workspace_roots[0]`) still prevents fallback to `process.cwd()` whenever any explicit directory was provided.
3. Align secret scanning (`scanHookInput`, `scanStagedForCommit`, `isSafeSecretStorageWrite`), `apply_patch` canonicalization, relative `git -C` branch checks, PR-thread checks, and lesson/feedback scoping on the same normalized directory.
4. Back every blocker and edge case with automated regression tests in `tests/cursor-gate-budget.test.js`.

**Non-Goals**
- Multi-tenant cloud state isolation (`tenantDataScope()` / `resolveAutoStoreDir` / `assertScopedDataPath`, which isolate cloud tenant state directories on disk) does NOT honor `toolInput.cwd` for project billing/scope identity (`gateExecution` keeps `projectKey: 'unassigned'` when `tenantDataScope()` is active).
- Does not change hook protocol schemas for external agent harnesses.

## Plan

Introduce `resolveToolCallCwd(toolInput = {}, options = {})` as the single source of truth for per-call directory resolution (`toolInput.cwd` trimmed and resolved relative to trimmed `options.cwd` if relative; fallback to trimmed `options.cwd`), suppress `process.cwd()` fallback in `resolveRepoRoot` whenever ANY explicit directory was supplied (even if nonexistent), and thread `resolveToolCallCwd` uniformly across `scripts/gates-engine.js` and `scripts/secret-scanner.js`.

## Detailed Implementation Plan

1. **Shared helper `resolveToolCallCwd(toolInput = {}, options = {})` (`scripts/gates-engine.js`)**
   - Trims `toolInput.cwd` (`rawCall`) and `options.cwd` (`rawSession`).
   - If `rawCall` is non-empty, returns `path.isAbsolute(rawCall) || !rawSession ? path.resolve(rawCall) : path.resolve(rawSession, rawCall)`.
   - Otherwise returns `rawSession ? path.resolve(rawSession) : ''`.
   - Hook entrypoints (`runCore`, `runAsyncCore`, `evaluateBlockingFloor`, `evaluateDeclarativeBlocks`, `evaluateSelfProtectHardFloor`, `canonicalizeHookInput`) continue reading top-level session/workspace cwd via `effectiveCallCwd(input, options)` (`options.cwd || input.cwd || workspace_roots[0]`) and pass it as `options.cwd`.
2. **`gateExecution` & `resolveRepoRoot` (`scripts/gates-engine.js`)**
   - `gateExecution(toolInput, options)` uses `resolveToolCallCwd(toolInput, options) || process.cwd()`.
   - `resolveRepoRoot(toolInput, options)` uses `effectiveCwd = resolveToolCallCwd(toolInput, options)` as `baseCwd` for resolving relative `--git-dir`/`--work-tree`, `-C` paths (`minusC`), `toolInput.repoPath`, and `effectiveCommandCwd(command, resolvedInput)` (which follows leading `cd` / `git -C`).
   - Candidate probing (`gitToplevel`) checks `[...minusC, commandCwd, resolvedRepoPath, effectiveCwd, hasExplicitDir ? null : process.cwd()]`, where `hasExplicitDir = Boolean(callCwd || sessionCwd || repoPathStr)`. Suppressing `process.cwd()` whenever ANY explicit dir was passed ensures a nonexistent `tool_input.cwd` returns `null` rather than leaking the hook runner's `process.cwd()`.
3. **`extractAffectedFiles` & `editsCustomCodexHooks` (`scripts/gates-engine.js`)**
   - `extractAffectedFiles` computes `targetCwd = resolveToolCallCwd(toolInput, options)` and passes `{ ...toolInput, cwd: targetCwd }` only when `targetCwd !== toolInput.cwd`.
   - `editsCustomCodexHooks(toolInput, options)` resolves relative edit paths against `resolveToolCallCwd(toolInput, options) || process.cwd()`.
4. **`isProtectedBranchPush` & `matchGate` (`scripts/gates-engine.js`)**
   - `isProtectedBranchPush(command, cwd)` resolves relative `-C <dir>` segments against `cwd || process.cwd()` (`path.resolve(base, m[1])`) instead of passing raw `m[1]` (which would resolve against `process.cwd()`).
   - `matchGate` passes `resolveToolCallCwd(toolInput, options) || undefined` to `isProtectedBranchPush`, and on the canonical retry pass preserves `-C <dir>` via verified `canonicalizeCommandPositions(originalCommand)` so `-C` to a feature branch is not misread against `callCwd`.
5. **Secret scanning, patch canonicalization, memory guard, PR-thread, & feedback/lesson helpers**
   - `scanHookInput` (`scripts/secret-scanner.js`): resolves trimmed `toolInput.cwd` ahead of `input.cwd || options.cwd` (supporting relative `toolInput.cwd` against session cwd) before checking `isSafeSecretStorageWrite`, `scanHookPaths`, and `scanHookCommand`.
   - `evaluateSecretGuard` (`scripts/gates-engine.js`): passes `resolveToolCallCwd(toolInput, { cwd: input.cwd }) || input.cwd` into `scanStagedForCommit`.
   - `canonicalizeHookInput` (`scripts/gates-engine.js`): passes `resolveToolCallCwd(rawToolInput, { cwd: effectiveCallCwd(input) }) || input.cwd` to `canonicalizeToolCall`.
   - `evaluateMemoryGuard`, `runAsyncCore`, and `runCore` (`scripts/gates-engine.js`): pass `resolveToolCallCwd(toolInput, options) || process.cwd()` to `isSafeSecretStorageWrite` (which exempts writes into local secret-storage dirs like `~/.config/thumbgate` from content blocking, so it MUST resolve relative `file_path` against `toolInput.cwd` rather than `input.cwd`).
   - `registerPrThreadResolutionClaimGate` (called from `evaluateGates*Inner` with `execution`) and `evaluatePendingPrThreadResolutionGate`: pass `options` to `resolveRepoRoot`.
   - `buildRelevantLessonContext`, `buildRelevantLessonContextAsync`, `evaluateSendGate`, `repeatAfterDenyCall`, and `rememberAllowedShellCommand`: resolve directory via `resolveToolCallCwd`.
6. **Tests & Changeset (`tests/cursor-gate-budget.test.js`, `.changeset/agent-4481-tool-input-cwd.md`)**
   - Keep both #7060 tests (hanging `fsmonitor` and `evaluateBlockingFloor` with top-level `input.cwd` only).
   - Test two-folder precedence (`sessionRepo` vs `callRepo` + relative `git -C ../call-repo`), nonexistent `tool_input.cwd` (`resolveRepoRoot === null`), staged secret scan in `callRepo` when `sessionRepo` is clean, relative `Write` secret scan when `input.cwd` is secret-storage dir but `tool_input.cwd` is public repo, and `evaluateMemoryGuard` / `gateExecution` scoping.

## Alternatives

- **Pass `{ callCwd, sessionCwd }` separately everywhere:** Unnecessary churn across 15+ helper signatures when `toolInput.cwd` and `options.cwd` already distinguish the two layers cleanly once normalized through `resolveToolCallCwd`.
- **Revert PR #7060 in full:** Reintroduces the `main` CI failures in `tests/cursor-gate-budget.test.js:165` and `tests/adr-check.test.js:215`.

## Accepted trade-offs

- Keeping `tenantDataScope()` strict isolation in `gateExecution` (`projectKey: 'unassigned'`) ensures `toolInput.cwd` never expands cloud tenant data paths (`resolveAutoStoreDir` / `assertScopedDataPath` reject unscoped paths).
- When `evaluateGates*Inner` passes `execution` (where `execution.cwd` is already resolved via `resolveToolCallCwd`) as `options` to downstream helpers, `toolInput.cwd` still dominates so the resolved directory remains invariant.

## Files

- `scripts/gates-engine.js`
- `scripts/secret-scanner.js`
- `tests/cursor-gate-budget.test.js`
- `.changeset/agent-4481-tool-input-cwd.md`
- `docs/designs/2026-12-28-agent-4481-tool-input-cwd-precedence.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/concepts_brief.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/comprehension.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/adversarial.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/readiness.md`
