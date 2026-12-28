---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-22-task-scope-allowed-systems.md
doc_sha256: 6e7fb2db50a4e51d315aa8a851c945d9474155b764932fee0d165b73428e7429
reviewer_run: a9afcaaac6ecfaa3c
verdict: GO
blockers: 0
---
Every behavioural claim in the doc matches the code (sanitizeSystemList, setTaskScope, the gate and its two call sites, the hard-block id, evaluateBlockingFloor, projectScopeKey using CLAUDE_PROJECT_DIR and not the shared active-project hint, currentScopeSessionId, loadGovernanceState, getScopeState, the hook, the server, the HTTP handler, state-backup). All adversarial Majors are fixed or recorded under Accepted trade-offs. No Blocker.

Majors, accepted as documentation hygiene (code and tests exist and pass): the Tests paragraph lists ten cases while the file has twelve; step 7a bundles four small changes after step 6. Nits: the redundant second system check in the standalone hook is by design; the timeout fallback shares the fail-open on an unreadable scope.

Verdict: GO
