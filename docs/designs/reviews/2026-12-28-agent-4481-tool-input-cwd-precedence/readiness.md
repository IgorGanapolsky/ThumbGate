---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-28-agent-4481-tool-input-cwd-precedence.md
doc_sha256: 423c0a656995e2f1741f55c4ecb8aff588e7f3207783fe75ecf999b4014aa181
reviewer_run: cf95c1bb-42c7-4a1b-948b-b440496e875f
verdict: GO
blockers: 0
---

### EGM Implementation Readiness Review (`AGENT-4481`)

- **Design Doc**: `docs/designs/2026-12-28-agent-4481-tool-input-cwd-precedence.md` (SHA-256 verified: `423c0a656995e2f1741f55c4ecb8aff588e7f3207783fe75ecf999b4014aa181`)
- **Adversarial Report**: `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/adversarial.md` (`e0d66529-fd7a-4482-8ea0-bcf15ac085ea`, `Verdict: GO`)
- **Branch Scope (`origin/main..HEAD`, `9d916a198..ac38e6336`)**: `.changeset/agent-4481-tool-input-cwd.md`, `scripts/gates-engine.js`, `scripts/secret-scanner.js`, `tests/cursor-gate-budget.test.js`, plus the design doc and `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/*`.
- **Verification**: `node --test tests/cursor-gate-budget.test.js` passed `20/20` (0 failed, 0 skipped).

#### Prior Adversarial Blockers/Majors & Updated Boundary Verification

1. **Prior Adversarial Blockers/Majors — All Confirmed Resolved**:
   - `resolveRepoRoot` (`scripts/gates-engine.js:1774-1825`): `hasExplicitDir = Boolean(callCwd || sessionCwd || repoPathStr)` suppresses `process.cwd()` fallback whenever any explicit directory was supplied, so nonexistent `tool_input.cwd` returns `null`.
   - Shared `resolveToolCallCwd` & double-join prevention (`scripts/gates-engine.js:10-28`, `:1777-1779`, `:5197`, `:7948-7949`, `:8026-8027`): `gateExecution` always sets `sessionCwd` (`''` when omitted), `evaluateSelfProtectHardFloor` sets `sessionCwd: effectiveCwd ?? ''`, `runAsyncCore`/`runCore` pass `sessionCwd: callCwd ?? ''`, and `resolveToolCallCwd`/`resolveRepoRoot` prefer `options.sessionCwd !== undefined ? options.sessionCwd : options.cwd`.
   - Secret scanning & `apply_patch` canonicalization (`scripts/secret-scanner.js:1619-1637`, `scripts/gates-engine.js:6423-6435`, `:7046-7060`): `evaluateSecretGuard` forwards `effectiveCallCwd(input, options)` to `scanHookInput` and `resolveToolCallCwd` to `scanStagedForCommit`; `scanHookInput` prioritizes `toolInput.cwd` (resolved against `options.cwd || input.cwd || workspace_roots[0]`) ahead of session cwd; `canonicalizeHookInput` resolves `patchCwd` via `resolveToolCallCwd` and preserves `cwd: patchCwd` (when `callCwd` was provided) and `repoPath` on the canonicalized object.
   - `self-protect-hooks-disable`, `isProtectedBranchPush`, `matchGate`, `evaluateMemoryGuard`, and PR-thread checks (`scripts/gates-engine.js:2357-2371`, `:2373-2386`, `:2692-2694`, `:2866-2880`, `:4092-4129`, `:5046-5083`, `:5276`): all thread `options`/`execution` and `resolveToolCallCwd` consistently, with `-C <dir>` resolved against `cwd || process.cwd()` and preserved via `canonicalizeCommandPositions(rawPushBase)` on canonical retry.

2. **Session-Scoped Safety Memory Boundary — Verified**:
   - `evaluateSendGate` (`scripts/gates-engine.js:7088`): binds `feedbackDir` to `resolveFeedbackDir({ cwd: effectiveCallCwd(input) || process.cwd() })`.
   - `repeatAfterDenyCall` (`scripts/gates-engine.js:7107`): binds `feedbackDir` to `resolveFeedbackDir({ cwd: effectiveCallCwd(input) || process.cwd() })` for both `evaluateRepeatAfterDeny` and `rememberDeniedCall`.
   - `evaluateRepeatAfterDeny` (`scripts/gates-engine.js:7120`): evaluates project scope via `gateExecution({}, { cwd: effectiveCallCwd(input) })` so `gateAppliesToProject` checks the session project (`projectKey` / `repoRootHash`) rather than a foreign `tool_input.cwd`.
   - `rememberAllowedShellCommand` (`scripts/gates-engine.js:7875`): records allowed shell commands to `resolveFeedbackDir({ cwd: effectiveCallCwd(input) || process.cwd() })`.
   - Regression coverage (`tests/cursor-gate-budget.test.js:467-578`): runs isolated `bin/cli.js gate-check` across `memSessionRepo` (`feature/session`) and `memCallRepo` (`main`) with `THUMBGATE_FEEDBACK_DIR` and `CLAUDE_PROJECT_DIR` unset; proves `recent-commands.jsonl` and `repeat-after-deny-state.json` write only to `memSessionRepo/.thumbgate/`, `send-gate.placeHold` denies subsequent `tool_input.cwd = memCallRepo` calls, the first `git push origin main` in `memCallRepo` still denies under `protected-branch-push`, and the repeated call denies under `repeat-after-deny`.

#### Findings

- **Blockers**: None.
- **Majors**: None.
- **Nits**:
  - `docs/designs/reviews/2026-12-28-agent-4481-tool-input-cwd-precedence/adversarial.md:5` records `doc_sha256: e23305a280bc8fffeb2ebb1eb17beb827f1f7574b5b83809caff22d1adcc204a` from before commit `ac38e6336` updated the design doc to `423c0a656995e2f1741f55c4ecb8aff588e7f3207783fe75ecf999b4014aa181` with the session-scoped safety memory boundary. The delta was audited directly here and aligns with the implementation and regression tests.

Verdict: GO
