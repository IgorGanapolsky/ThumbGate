---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-22-task-scope-allowed-systems.md
doc_sha256: 0dea90209981084a9b59fcf3a48c186ce9f6e7fd47ac328fa4f81af8e0ef469b
reviewer_run: a6a2a52ec8f6316e7
verdict: GO
blockers: 0
---

Round 2 review of the revised doc (round 1 run a111f451cd620036a was also GO).

Blocker: none. The reviewer could paraphrase every section.

Major (as reported):
1. Several internal terms used without definition (settingsOnlyFloor, declarative gates, security baseline, gate-check hook, governance-state.json, currentScopeSessionId, recordStructuralGateBlock).
2. The shared-scope-file change is easy to miss; it should be signalled near the top.
3. The limit is kept across a new taskId; the doc should say how a person sees the inherited list.
4. Normalisation edge cases (blank after stripping `mcp__`) are not specified.

Resolution: Terms now defines lease, posture, hard block, hook/server/standalone/paired; Goals names the shared-file side effect; the trade-off is spelled out and `get_scope_state` shows the stored list. Remaining term and edge-case gaps are accepted: they are named in code and tests, and `sanitizeSystemList` rejects a blank entry after normalising.

Verdict: GO.
