---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-28-agent-4421-ci-cwd-scoping.md
doc_sha256: acd38fb3f6c737f94207a28808af23145ff0d52d249ffd5e7de931c35e627149
reviewer_run: 2262ca2a-ea32-4e26-a78a-b7affcc0e815
verdict: GO
blockers: 0
---

## Verdict: GO (0 Blockers, 3 Majors, 2 Nits)

### Round 1 -> Round 2 Resolution
All 4 Blockers from initial review (`8450a9ce-bba1-49b2-9b65-56cae69e4533`, NO-GO on initial draft `84b64548...`) were resolved and verified on re-audit (`2262ca2a-ea32-4e26-a78a-b7affcc0e815`):
- **Blocker 1 (`auto-promote-gates.js` split-brain & `tenantDataScope`):** Unified under `resolveAutoStoreDir(options)` with `tenantDataScope()` checked first.
- **Blocker 2 (`options.cwd > toolInput.cwd` trust precedence):** Enforced in `effectiveCallCwd`, `gateExecution`, `resolveRepoRoot`, `extractAffectedFiles`, and `matchGate`.
- **Blocker 3 (`matchGate` & `evaluateCatastrophicDeclarativeGate` propagation):** Precomputed `sharedAffected*` passed via `executionWithAffected` and forwarded inside `matchGate`.
- **Blocker 4 (`feature-spec-standard.md` Risks & Limits):** Added dedicated `## Risks, Limits & Mitigations` section.

### Remaining Findings Resolved After Re-Audit
1. **Major (`resolveRepoRoot`):** Suppressed untrusted `toolInput.cwd` / `toolInput.repoPath` fallback when trusted `options.cwd` is supplied.
2. **Major (`runAsyncCore`/`runCore` `lessonCwd`):** Reused `callCwd` for `lessonCwd`.
3. **Major (`evaluateDeclarativeBlocks`):** Spread caller `options` into `gateExecution` (`{ ...options, ...hookAuditOptions(input), ... }`).
4. **Nit (`evaluateGatesAsyncInner`/`evaluateGatesInner`):** Computed `sharedAffected*` before `evaluateStatefulHelperBypassGate` so `extractAffectedFiles` runs once per call.
5. **Nit (`evaluateSelfProtectHardFloor`):** Passed `effectiveCwd ? { cwd: effectiveCwd } : {}` to `recordStructuralGateBlock`.
