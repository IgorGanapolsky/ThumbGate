---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-28-agent-4481-tool-input-cwd-precedence.md
doc_sha256: 8374b4d1c631b25fad3e34c5abfbb3234264cd3df77614dbf0e794111f28999a
reviewer_run: d53b9513-6a2e-440e-92c8-975e0d0a2a93
verdict: GO
blockers: 0
---

### What this proposes
This design document proposes restoring `tool_input.cwd` precedence ahead of session-level `options.cwd` across `scripts/gates-engine.js` (`gateExecution`, `resolveRepoRoot`, `extractAffectedFiles`, `matchGate`, and `evaluateMemoryGuard`). When `tool_input.cwd` is present, gate checks and repo-root resolution target that per-call directory; when it is omitted, they fall back to `options.cwd` (populated from top-level `input.cwd`) and suppress fallback to `process.cwd()`.

### Findings
1. **Major** (`explicitExistingDir` condition): `explicitExistingDir` was not defined inline. **Resolved in `fc535d150568a30cfc5dbfba73815e4536b881ed476bb2fc9288e9793c143091`:** replaced by explicit `hasExplicitDir = Boolean(callCwd || sessionCwd || repoPathStr)` and explained inline.
2. **Major** (`effectiveCallCwd` & entrypoints): `effectiveCallCwd`, `evaluateBlockingFloor`, `evaluateGates*`, and `gate-check` locations and wiring were not described inline. **Resolved in `fc535d150568a30cfc5dbfba73815e4536b881ed476bb2fc9288e9793c143091`:** documented explicitly in Detailed Implementation Plan item 1.
3. **Major** (`evaluateMemoryGuard`, `isSafeSecretStorageWrite`, `tenantDataScope()`): needed inline explanations of why `tenantDataScope()` keeps `projectKey: 'unassigned'` and what `isSafeSecretStorageWrite` checks. **Resolved in `fc535d150568a30cfc5dbfba73815e4536b881ed476bb2fc9288e9793c143091`:** added Goals & Non-Goals, inline explanation of `isSafeSecretStorageWrite`, and clarification under Accepted trade-offs.
4. **Major** (`fsmonitor` & #7060 CI failures): needed inline explanation of `tests/cursor-gate-budget.test.js:165` (`core.fsmonitor`) and `tests/adr-check.test.js:215`. **Resolved in `fc535d150568a30cfc5dbfba73815e4536b881ed476bb2fc9288e9793c143091`:** explained inline in `Problem`.
5. **Nit**: Undefined helper names (`effectiveCommandCwd`, `commandCwd`), inconsistent `.trim()`, and unlinked PR/issue references. **Resolved in `fc535d150568a30cfc5dbfba73815e4536b881ed476bb2fc9288e9793c143091`:** added links, unified normalization via `resolveToolCallCwd`, and defined helper behavior inline.

Verdict: GO
