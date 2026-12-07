---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-07-ship-gate-evidence-depth.md
doc_sha256: 97360aaca733c7db22e00e8a2cf1c4bdeebd7d1b20967794276d9c4c9d69e928
reviewer_run: a2a4059390ddc42a1
verdict: GO
blockers: 0
---

Verdict: GO, no Blocker. A fresh reader understood the proposal (add an evidence-depth line to the ship gate comment, observe mode first, enforce mode later) and asked for the following.

## Major

1. Terms used without definition: ship gate, sticky comment, verdict (auto/human/hold), routine, fastTests. Add a glossary or link to docs/ops/ship-pipeline.md. **Resolved:** the revised doc opens with a Terms section and links the pipeline doc.
2. The `baseline` field of evidenceFor is never defined. **Resolved:** defined as the fastTests that were selected; it is printed on the line.
3. "chosen" versus "selected" confusing; selection mechanism not explained. **Resolved:** Terms section defines selected, baseline and chosen and says how selectTests picks tests.
4. The problem is asserted, and a file-name heuristic looks disconnected from "older versions". **Resolved:** the Problem section now names the limit plainly (the heuristic says what kind of test ran, not whether it exercises an old reader) and why that is still a useful signal.
5. Two sources for contract paths not reconciled. **Resolved:** the policy is the only source; the fallback constant in pr-receipt is deleted, and the classifier lives in ship-policy.js.
6. The "gate reads policy from main" claim is unexplained. **Resolved:** the doc cites the workflow step and the humanReviewPaths entry.

## Nit

Links for the article and PR 5795; why proof and smoke count; undefined `present`; rollout mechanism and threshold; one term for the held state; how to pick a PR for the verify step. **Resolved** in the revised doc (named `needs-igor` verdict, flip threshold, JSON output field, verify against a named PR).
