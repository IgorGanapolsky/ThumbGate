---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-01-ship-gate-fork-review-readonly.md
doc_sha256: 7f6451dce918a005c29d82287f1b0cc68fd37a08ce297cb4675cc2fec015a140
reviewer_run: a6b0c50f90b54b780
verdict: GO
blockers: 0
---

# Comprehension review

Fresh egm-comprehension subagent, persona vendor/elephant-goldfish-model/agents/comprehension.md, read the doc only. Every section paraphrased cleanly; no Blockers.

## Findings and resolution

1. Major: the doc never says what makes a contributor "trusted". Resolved: Problem now names `config/ship-policy.json` `autoMerge.trustedForkAuthors.authors`.
2. Major: what re-runs the gate for a trusted fork PR after a review, now that the review run can't merge? Resolved: Problem lists the dispatch workflow's triggers (no review events); Accepted trade-offs explains the hourly steward pickup.
3. Nit: concurrency group not shown. Resolved: Plan item 1 spells out the group and suffixes.
4. Nit: "sticky" undefined. Resolved: defined in the Problem section.
5. Nit: verify step mixes expected and observed. Resolved: split into Expected / Observed with the labels seen on #5435.
6. Nit: untested YAML gap not marked accepted. Resolved: listed under Accepted trade-offs.

VERDICT: GO
