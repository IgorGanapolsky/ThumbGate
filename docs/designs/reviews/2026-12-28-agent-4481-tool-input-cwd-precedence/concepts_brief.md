# Concepts Brief: Restore `tool_input.cwd` Precedence Over Session `options.cwd` (`AGENT-4481`)

## Goal
Fix the security regression introduced in PR #7060 (`9d916a198`), where `options.cwd` (the hook session folder) overrode `tool_input.cwd` (the tool call's explicit working directory), causing ThumbGate gates to judge the session folder instead of the repo/files the command actually touches.

## Constraints & Scope
- Keep PR #7060's fix working: when `tool_input.cwd` is omitted (`cursor-shell-gate` / `evaluateBlockingFloor`), top-level `input.cwd` (`options.cwd`) must still be used and `process.cwd()` fallback must still be suppressed when an explicit directory exists.
- When `tool_input.cwd` is present and differs from session `options.cwd`, `tool_input.cwd` must win for:
  - `resolveRepoRoot(toolInput, options)`
  - `extractAffectedFiles(toolName, toolInput, options)`
  - `matchGate(...)` (`protected-branch-push` via `isProtectedBranchPush`)
  - `gateExecution(toolInput, options)`
  - `evaluateMemoryGuard(...)` (`isSafeSecretStorageWrite`)
- Add a regression test verifying that when session `cwd` (`repoA` on `feature/session`) and `tool_input.cwd` (`repoB` dirty and on `main`) differ, both `git add . && git commit` (strict mode `task-scope-required`) and bare `git push` (`protected-branch-push`) are denied on `repoB`.

## Assumptions
- In all hook runners (`gate-check`, `cursor-shell-gate`, `evaluateBlockingFloor`, `runCore`, `runAsyncCore`), top-level `input.cwd` represents the session/workspace root, while `tool_input.cwd` represents the per-tool-call directory override when an agent targets another repository.
- Git `-C <dir>`, `--git-dir` / `--work-tree`, and leading `cd <dir>` within a shell command remain highest priority inside `resolveRepoRoot` and `effectiveCommandCwd`, anchored against `tool_input.cwd || options.cwd`.
