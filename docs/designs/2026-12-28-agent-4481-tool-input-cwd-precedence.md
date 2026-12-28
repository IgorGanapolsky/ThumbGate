# Design Doc: Restore `tool_input.cwd` Precedence Over Session `options.cwd` ([AGENT-4481](https://linear.app/igorganapolsky/issue/AGENT-4481))

## Problem

[PR #7060](https://github.com/IgorGanapolsky/ThumbGate/pull/7060) (`9d916a198`) fixed timeouts and path-resolution drift in `evaluateBlockingFloor`, `evaluateGates*`, and `getAutoGatesPath` when hook callers pass only top-level `input.cwd` (`options.cwd`) and omit `tool_input.cwd`. (Without `input.cwd` fallback, `resolveRepoRoot` walked `process.cwd()` — on CI, the 4,761-file `ThumbGate` checkout rather than a small fixture repo whose `core.fsmonitor` git config hung `tests/cursor-gate-budget.test.js:165`, and `tests/adr-check.test.js:215` hit `env.PWD` instead of fixture feedback rules.)

However, #7060 placed session `options.cwd` ahead of per-call `tool_input.cwd` across `scripts/gates-engine.js`. When an agent session runs inside `repoA` (`input.cwd` -> `options.cwd`) and issues a tool call targeting a different folder `repoB` (`tool_input.cwd = repoB`), ThumbGate evaluated `repoA` instead of `repoB`:
- Unscoped `git add . && git commit -m x` in dirty `repoB` saw clean `repoA` (`affectedFiles = []`) and bypassed `task-scope-required`.
- Bare `git push` in `repoB` (checked out on `main`) checked `HEAD` in `repoA` (on a feature branch) and missed `protected-branch-push`.
- `evaluateSecretGuard` (`scanHookInput` / `scanStagedForCommit`), `canonicalizeHookInput`, `isSafeSecretStorageWrite`, relative `git -C` push targets, PR-thread checks, and lesson/feedback context helpers also read `input.cwd` or `process.cwd()` instead of resolving against `tool_input.cwd`.

## Goals & Non-Goals

**Goals**
1. Ensure per-call `tool_input.cwd` always beats session `options.cwd`, resolving relative `tool_input.cwd` once against `sessionCwd` without double-joining downstream.
2. Preserve #7060's fix: when `tool_input.cwd` is omitted or whitespace-only, `effectiveCallCwd(input, options)` (`options.cwd || input.cwd || workspace_roots[0]`) still prevents fallback to `process.cwd()` whenever any explicit directory was provided.
3. Align secret scanning (`scanHookInput`, `scanStagedForCommit`, `isSafeSecretStorageWrite`), `apply_patch` canonicalization (keeping `cwd`/`repoPath` on the canonicalized object), `self-protect-hooks-disable` (`editsCustomCodexHooks`, `shellPatchCwd`), relative `git -C` branch checks, PR-thread checks, and lesson/feedback helpers on the same normalized directory.
4. Back every blocker and edge case (including relative `tool_input.cwd` and `workspace_roots[0]`) with automated regression tests in `tests/cursor-gate-budget.test.js`.

**Non-Goals**
- Multi-tenant cloud state isolation (`tenantDataScope()` / `resolveAutoStoreDir` / `assertScopedDataPath`, which isolate cloud tenant state directories on disk) does NOT honor `toolInput.cwd` for project billing/scope identity (`gateExecution` keeps `projectKey: 'unassigned'` when `tenantDataScope()` is active).
- Does not change hook protocol schemas for external agent harnesses.

## Plan

Introduce `resolveToolCallCwd(toolInput = {}, options = {})` as the single source of truth for per-call directory resolution (`toolInput.cwd` trimmed and resolved relative to `options.sessionCwd ?? options.cwd`; fallback to trimmed session cwd), preserve `sessionCwd` in `gateExecution` and lesson contexts so downstream helpers never double-join relative `tool_input.cwd`, suppress `process.cwd()` fallback in `resolveRepoRoot` whenever ANY explicit directory was supplied, and thread `resolveToolCallCwd` uniformly across `scripts/gates-engine.js` and `scripts/secret-scanner.js`.

## Detailed Implementation Plan

1. **Shared helper `resolveToolCallCwd(toolInput = {}, options = {})` (`scripts/gates-engine.js`)**
   - Trims `toolInput.cwd` (`rawCall`) and `options.sessionCwd ?? options.cwd` (`rawSession`).
   - If `rawCall` is non-empty, returns `path.isAbsolute(rawCall) || !rawSession ? path.resolve(rawCall) : path.resolve(rawSession, rawCall)`.
   - Otherwise returns `rawSession ? path.resolve(rawSession) : ''`.
   - Using `options.sessionCwd !== undefined ? options.sessionCwd : options.cwd` makes `resolveToolCallCwd(toolInput, execution)` idempotent even when `toolInput.cwd` is relative (e.g., `'packages/api'`) and `execution.cwd` is already resolved (`'/workspace/monorepo/packages/api'`).
   - Hook entrypoints (`runCore`, `runAsyncCore`, `evaluateBlockingFloor`, `evaluateDeclarativeBlocks`, `evaluateSelfProtectHardFloor`, `canonicalizeHookInput`) continue reading top-level session/workspace cwd via `effectiveCallCwd(input, options)` (`options.cwd || input.cwd || workspace_roots[0]`).
2. **`gateExecution` & `resolveRepoRoot` (`scripts/gates-engine.js`)**
   - `gateExecution(toolInput, options)` always captures `sessionCwd = options.sessionCwd !== undefined ? options.sessionCwd : (options.cwd ?? '')` (`''` when omitted, never `undefined`), resolves `cwd = resolveToolCallCwd(toolInput, { sessionCwd }) || process.cwd()`, and emits `sessionCwd` on `execution` alongside `cwd`, `projectKey`, and `repoRootHash`.
   - `resolveRepoRoot(toolInput, options)` reads `options.sessionCwd !== undefined ? options.sessionCwd : options.cwd` for `sessionCwd` (aligned with `resolveToolCallCwd`), uses `effectiveCwd = resolveToolCallCwd(toolInput, options)` as `baseCwd` for resolving relative `--git-dir`/`--work-tree`, `-C` paths (`minusC`), trimmed `toolInput.repoPath`, and `effectiveCommandCwd(command, resolvedInput)` (which trims `toolInput.cwd` and follows leading `cd` / `git -C`).
   - Candidate probing (`gitToplevel`) checks `[...minusC, commandCwd, resolvedRepoPath, effectiveCwd, hasExplicitDir ? null : process.cwd()]`, where `hasExplicitDir = Boolean(callCwd || sessionCwd || repoPathStr)`. Suppressing `process.cwd()` whenever ANY explicit dir was passed ensures a nonexistent `tool_input.cwd` returns `null` rather than leaking the hook runner's `process.cwd()`.
3. **`extractAffectedFiles`, `editsCustomCodexHooks`, & `matchSelfProtectHardFloor` (`scripts/gates-engine.js`)**
   - `extractAffectedFiles` computes `targetCwd = resolveToolCallCwd(toolInput, options)` and passes `{ ...toolInput, cwd: targetCwd }` only when `targetCwd` is non-empty and `targetCwd !== toolInput.cwd`.
   - `editsCustomCodexHooks(toolInput, options)` resolves relative edit paths against `resolveToolCallCwd(toolInput, options) || process.cwd()`. `evaluateSelfProtectHardFloor` passes `{ ...(effectiveCwd ? { cwd: effectiveCwd } : {}), sessionCwd: effectiveCwd ?? '' }` into `extractAffectedFiles` and `matchSelfProtectHardFloor` (never passing resolved `actionCwd` as `options.cwd`), and `matchSelfProtectHardFloor` forwards `options` to `editsCustomCodexHooks` and `resolveToolCallCwd(toolInput, options)` to `shellPatchCwd`.
4. **`isProtectedBranchPush` & `matchGate` (`scripts/gates-engine.js`)**
   - `isProtectedBranchPush(command, cwd)` resolves relative `-C <dir>` segments against `cwd || process.cwd()` (`path.resolve(base, m[1])`) instead of passing raw `m[1]`.
   - `matchGate` passes `resolveToolCallCwd(toolInput, options) || undefined` to `isProtectedBranchPush`, and on the canonical retry pass preserves `-C <dir>` via verified `canonicalizeCommandPositions(originalCommand)` so `-C` to a feature branch is not misread against `callCwd`.
5. **Secret scanning, `apply_patch` canonicalization, memory guard, PR-thread, & feedback/lesson helpers**
   - `scanHookInput` (`scripts/secret-scanner.js`): resolves trimmed `toolInput.cwd` ahead of `options.cwd || input.cwd || workspace_roots[0]` (resolving relative `toolInput.cwd` against session/workspace cwd) before checking `isSafeSecretStorageWrite`, `scanHookPaths`, and `scanHookCommand`.
   - `evaluateSecretGuard` (`scripts/gates-engine.js`): receives `options` from `evaluateUnconditionalHardFloorRaw`, computes `sessionCwd = effectiveCallCwd(input, options)`, passes `{ cwd: sessionCwd }` to `scanHookInput`, and passes `resolveToolCallCwd(toolInput, { cwd: sessionCwd }) || sessionCwd` to `scanStagedForCommit`.
   - `canonicalizeHookInput` (`scripts/gates-engine.js`) & `patchedEdits` (`scripts/gate-check-core.js:133-155`): `canonicalizeHookInput` resolves `patchCwd = resolveToolCallCwd(rawToolInput, { cwd: effectiveCallCwd(input) }) || sessionCwd` and preserves `cwd: patchCwd` (when `callCwd` was provided) and `repoPath`; `patchedEdits` in `gate-check` resolves `patchCwd` the same way before `applyPatchInput(rawToolInput, patchCwd)` and forwards explicit `cwd` and `repoPath` onto every split `Edit` payload so `gate-check` judges `tool_input.cwd` rather than `input.cwd`.
   - `evaluateMemoryGuard`, `runAsyncCore`, and `runCore` (`scripts/gates-engine.js`): pass `resolveToolCallCwd(toolInput, options) || process.cwd()` to `isSafeSecretStorageWrite`.
   - `registerPrThreadResolutionClaimGate` (called with `execution`) and `evaluatePendingPrThreadResolutionGate`: pass `options` to `resolveRepoRoot`.
   - `buildRelevantLessonContext`, `buildRelevantLessonContextAsync` (passing `sessionCwd: callCwd ?? ''` alongside `cwd: lessonCwd`): align on `effectiveCallCwd(input)` + `resolveToolCallCwd`.
   - **Session-scoped safety memory & learned-rule store lookup (`loadGatesConfig`, `evaluateSendGate`, `repeatAfterDenyCall`, `evaluateRepeatAfterDeny`, `rememberAllowedShellCommand`):** Look up holds (`send-gate-state.json`), denial memory (`repeat-after-deny-state.json`), learned `repeat-after-deny` project scope (`gateExecution({}, { cwd: effectiveCallCwd(input) })`), and recent shell commands (`recent-commands.jsonl`) by **`effectiveCallCwd(input) || process.cwd()`**; in `loadGatesConfig` (`scripts/gates-engine.js:744-870`), collect deduplicated `autoGateCandidates` (`{ path, fromSession }`) with session candidates (`options.sessionCwd` + its `resolveRepoRoot`) ahead of call candidates (`options` + `options.cwd` + its `resolveRepoRoot`), filter each normalized rule by `gateAppliesToProject(g, options.projectKey, options)` BEFORE merging/capping when `validProjectKey(options.projectKey)` is present, prevent weaker call-store rules from replacing stronger/session entries on ID collision, and allocate the shared `FREE_TIER_MAX_GATES` budget in unified session-first order (`[...sessionAuto, ...sessionLesson, ...callAuto, ...callLesson]`, excluding `origin === 'team'` from the personal cap) so free-tier crowding or same-ID warn rules in `callRepo` or `A/sub/.thumbgate/` never displace session auto-gates or `lesson-checks.json` checks, while project-scoped repo/file/secret checks still target `tool_input.cwd`.
6. **Tests & Changeset (`tests/cursor-gate-budget.test.js`, `.changeset/agent-4481-tool-input-cwd.md`)**
   - Keep both #7060 tests (hanging `fsmonitor` and `evaluateBlockingFloor` with top-level `input.cwd` only).
   - Test two-folder precedence (`sessionRepo` vs `callRepo`, relative `tool_input.cwd = 'packages/api'`, omitted session cwd with relative `tool_input.cwd`, relative `git -C ../call-repo`), nonexistent `tool_input.cwd` (`resolveRepoRoot === null`), `workspace_roots[0]` without `input.cwd`, staged secret scan in `callRepo`, relative `Write` secret scan when `input.cwd` is secret-storage dir (both direct `scanHookInput` and isolated CLI `gate-check` with `strictEnv`), `apply_patch` `cwd` preservation end-to-end (`secret-exfiltration` on AWS key in `subRepo`), relative `Edit`/`Bash apply_patch <<` `$CODEX_HOME` hard floor, `evaluateGates` two-folder commit check, two-repo session-memory persistence with `CLAUDE_PROJECT_DIR` unset (`rememberAllowedShellCommand`, `evaluateSendGate`, `rememberDeniedCall`, `evaluateRepeatAfterDeny`), and learned auto-gates + `lesson-checks.json` under the free-tier cap (unscoped auto/lesson in `A` vs 3 blocks in `B`, same-ID `warn` in `B` vs `block` in `A`, `A/sub` store with 3 blocks vs `A` auto/lesson project blocks, and `session/sub` -> `A` unscoped lookup).

## Risks & Mitigations

- **Risk (Spoofed or decoy `tool_input.cwd` vs `options.cwd`):** Unlike PR #7060 (which treated `options.cwd` as trusted over `tool_input.cwd`), letting `tool_input.cwd` win assumes hooks pass the real working folder where a command executes; a buggy/adversarial caller supplying a nonexistent or clean decoy `tool_input.cwd` could cause `resolveRepoRoot` (`hasExplicitDir`) to return `null` and skip `task-scope-required` or `protected-branch-push`.
  - **Mitigation:** Explicit `git -C` (`minusC`), `--git-dir`/`--work-tree`, and leading `cd` inside the command itself still win ahead of `tool_input.cwd` inside `resolveRepoRoot` and `effectiveCommandCwd`; unconditional hard-floor rules (catastrophic commands, secret scanning on inline text/paths, financial/canary/self-protect) still execute regardless of repo root.
- **Risk (Relative `tool_input.cwd` double-resolution when passing `execution` downstream):** Passing `execution` (where `execution.cwd` is already resolved) as `options` alongside raw relative `tool_input.cwd` would double-join relative segments (`monorepo/packages/api/packages/api`).
  - **Mitigation:** `gateExecution` always stores `sessionCwd` (`options.cwd ?? ''` when omitted, never `undefined`), `evaluateSelfProtectHardFloor` passes `sessionCwd: effectiveCwd ?? ''`, `runAsyncCore`/`runCore` pass `sessionCwd: callCwd ?? ''` alongside `lessonCwd`, and `resolveToolCallCwd` prioritizes `options.sessionCwd !== undefined ? options.sessionCwd : options.cwd`, keeping repeated calls strictly invariant.

## Alternatives

- **Pass `{ callCwd, sessionCwd }` separately everywhere:** Unnecessary churn across 15+ helper signatures when `execution.sessionCwd` cleanly preserves the anchor for `resolveToolCallCwd`.
- **Revert PR #7060 in full:** Reintroduces the `main` CI failures in `tests/cursor-gate-budget.test.js:165` and `tests/adr-check.test.js:215`.

## Accepted trade-offs

- Keeping `tenantDataScope()` strict isolation in `gateExecution` (`projectKey: 'unassigned'`) ensures `toolInput.cwd` never expands cloud tenant data paths (`resolveAutoStoreDir` / `assertScopedDataPath` reject unscoped paths).
- Preserving `toolInput.cwd` on `apply_patch` canonicalization only when explicitly supplied avoids altering the canonical key shape for plain session-scoped `apply_patch` calls.

## Files

- `scripts/gates-engine.js`
- `scripts/gate-check-core.js`
- `scripts/secret-scanner.js`
- `tests/cursor-gate-budget.test.js`
- `.changeset/agent-4481-tool-input-cwd.md`
- `docs/designs/2026-12-28-agent-4481-tool-input-cwd-precedence.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/concepts_brief.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/comprehension.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/adversarial.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/readiness.md`

<!-- design-review
verdict: GO
doc_sha256: 3f28a9cef44b5038ab83b66e694d1ccc246eb07376bebe3ae21867be291ae29f
author_run: e6317f7b-0969-4460-9d9a-15f5f00fa9f4
stamped_at: 2026-12-28T15:03:18Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/comprehension.md
report_sha256 comprehension: b79a94b183e18a08be81dbbc64068d7f15592da74df278fc78c2a8d5a597e6ad
review adversarial: docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/adversarial.md
report_sha256 adversarial: 3f9b6c4bdbd93a9ee505a96e6009e77a634869efd28feddab47ca4ce5d6b5500
review readiness: docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/readiness.md
report_sha256 readiness: 8ba5add46d01f343481a3cb3be3460c835dfa694bfc3afa911f39c7f28aa7183
-->
