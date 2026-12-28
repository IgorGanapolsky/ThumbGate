# Design Doc: Restore `tool_input.cwd` Precedence Over Session `options.cwd` (`AGENT-4481`)

## Problem

PR #7060 (`9d916a198`) fixed `evaluateBlockingFloor` / `evaluateGates*` hanging or mis-scoping when a hook caller only passed top-level `input.cwd` (`options.cwd`) and omitted `tool_input.cwd`. However, #7060 placed `options.cwd` ahead of `tool_input.cwd` (`options.cwd || toolInput.cwd`) in `gateExecution`, `resolveRepoRoot`, `extractAffectedFiles`, `matchGate` (`protected-branch-push`), and `evaluateMemoryGuard` (`isSafeSecretStorageWrite`).

When an agent session runs inside folder `repoA` (`input.cwd` -> `options.cwd`) and issues a tool call targeting a different repo `repoB` (`tool_input.cwd = repoB`), ThumbGate evaluated `repoA` instead of `repoB`:
- Unscoped `git add . && git commit -m x` in dirty `repoB` saw clean `repoA` (`affectedFiles = []`) and skipped `task-scope-required`.
- Bare `git push` in `repoB` (checked out on `main`) checked `HEAD` in `repoA` (on a feature branch) and failed to trigger `protected-branch-push`.

## Plan

Restore per-call `tool_input.cwd` precedence ahead of session `options.cwd`, while retaining `options.cwd` (`effectiveCallCwd(input, options)`) as the fallback whenever `tool_input.cwd` is omitted and continuing to suppress `process.cwd()` fallback when an explicit existing directory was given.

## Detailed Implementation Plan

1. **`gateExecution(toolInput = {}, options = {})` (`scripts/gates-engine.js`)**
   - Resolve `cwd` via `toolInput?.cwd || options.cwd || process.cwd()`.
   - When `tool_input.cwd` is set, project identity, `repoRootHash`, and `execution.cwd` reflect the target repo; when omitted, `options.cwd` (`input.cwd`) prevents hitting `process.cwd()`.
2. **`resolveRepoRoot(toolInput = {}, options = {})` (`scripts/gates-engine.js`)**
   - Trim `callCwd = String(toolInput.cwd || '').trim()` and `sessionCwd = String(options.cwd || '').trim()`.
   - Anchor relative `--git-dir` / `--work-tree`, `-C` paths, and `effectiveCommandCwd` to `effectiveCwd = callCwd || sessionCwd` (instead of letting `sessionCwd` overwrite `callCwd`).
   - Probe candidates in order: `[...minusC, commandCwd, toolInput.repoPath, callCwd, callCwd ? null : sessionCwd, explicitExistingDir ? null : process.cwd()]`. If `callCwd` is present, never silently fall back to `sessionCwd` or `process.cwd()` (except when `explicitExistingDir` is false).
3. **`extractAffectedFiles(toolName, toolInput = {}, options = {})` (`scripts/gates-engine.js`)**
   - Compute `callCwd = String(toolInput.cwd || '').trim()` and construct `inputWithCwd = !callCwd && options.cwd ? { ...toolInput, cwd: options.cwd } : toolInput`, never mutating caller input and never overwriting an explicit `toolInput.cwd`.
4. **`matchGate(...)` (`scripts/gates-engine.js`)**
   - For `protected-branch-push`, pass `toolInput.cwd || options.cwd` to `isProtectedBranchPush(toolInput.command, toolInput.cwd || options.cwd)`.
5. **`evaluateMemoryGuard(...)` (`scripts/gates-engine.js`)**
   - Pass `toolInput.cwd || options.cwd || process.cwd()` to `isSafeSecretStorageWrite`.
6. **Tests & Changeset**
   - Keep both existing PR #7060 tests in `tests/cursor-gate-budget.test.js` (hanging `fsmonitor` and `evaluateBlockingFloor` with top-level `input.cwd` only).
   - Add `'two-folder tool_input.cwd beats session input.cwd for commit scope and protected-branch push (AGENT-4481)'` in `tests/cursor-gate-budget.test.js`, testing CLI `gate-check` (strict mode `task-scope-required` + `protected-branch-push`) and `evaluateBlockingFloor` (`protected-branch-push`).
   - Add patch changeset `.changeset/agent-4481-tool-input-cwd.md`.

## Alternatives

- **Pass a separate `{ callCwd, sessionCwd }` option everywhere:** More invasive across 15+ helper signatures with no behavioral benefit when `tool_input.cwd` already encodes per-call overrides and `options.cwd` carries `input.cwd`.
- **Revert PR #7060 in full:** Unacceptable because reverting #7060 reintroduces the `main` CI failures in `tests/cursor-gate-budget.test.js:165` and `tests/adr-check.test.js:215`.

## Accepted trade-offs

- Keeping `tenantDataScope()` strict isolation in `gateExecution` (`projectKey: 'unassigned'`) means `toolInput.cwd` only scopes local repo project identity and filesystem/git checks, never widening multi-tenant cloud state paths (already protected by `resolveAutoStoreDir` and `assertScopedDataPath`).
- In `resolveRepoRoot`, when `callCwd` is a non-empty nonexistent path and `sessionCwd` is a valid directory, skipping `sessionCwd` avoids mis-attributing a broken call directory to the session repo, which matches pre-#7060 behavior (`gitToplevel` returns `null`).

## Files

- `scripts/gates-engine.js`
- `tests/cursor-gate-budget.test.js`
- `.changeset/agent-4481-tool-input-cwd.md`
- `docs/designs/2026-12-28-agent-4481-tool-input-cwd-precedence.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/concepts_brief.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/comprehension.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/adversarial.md`
- `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/readiness.md`
