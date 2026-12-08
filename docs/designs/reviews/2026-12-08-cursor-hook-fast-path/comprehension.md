---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-08-cursor-hook-fast-path.md
doc_sha256: 9a932c3509803abd14b80688f71ead3d3e302390fd712e4e99730ae4951cd4db
reviewer_run: a549ede7cc84db5fe
verdict: GO
blockers: 0
---

Earlier round (revision 4e8a6731, a different reviewer run a166aa38c41919d75) said GO with five Majors on the first draft; the first draft was then reworked. This report is the second run, on revision 9a932c35.

Reviewer summary: a naive reader could paraphrase every section. Cursor's three hooks load the engine on every call and the MCP hook often misses its 2,500 ms budget; the design shares the Claude Code one-shot options, raises the MCP budget to 5,000 ms and puts the existing read-only fast path in front of the Cursor shell gate.

Findings and resolution:
- Major 1, "floor" used with two meanings. Resolved: Terms now defines the floor (`evaluateBlockingFloor`) and calls the fast path's checks "fast-path checks".
- Major 2, no-denied-command-allowed not shown for the shell fast path. Resolved: Risks adds the no-regression argument and the test list adds Cursor-shaped fall-through cases (push, secret paths, redirect, rm, strict mode, fast path off).
- Major 3, undefined terms (lessons, lexicalLessons, skipLessons, dense model). Resolved in Terms.
- Major 4, "lessons only advise" under-supported. Resolved: the adversarial review confirmed in the engine that the only lesson-dependent deny is under THUMBGATE_STRICT_KNOWLEDGE_CONFLICT, which hookRunOptions keeps loading.
- Major 5, two baselines (1,348 vs 739 a day). Resolved: Problem and Risks now give the window and say 739 is the busiest day, about 450 a day over three days.
- Nits (owner's machine wording, what the 133 ms figure compares, the empty-object allow convention, rejected off-switch wording) were applied where cheap.

Verdict: GO (no Blocker).
