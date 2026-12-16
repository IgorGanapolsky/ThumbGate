---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-16-incident-gate-fixes.md
doc_sha256: 27486312d69dbff24d13d86875af102332bd058ea8191c753b9385065658f9d0
reviewer_run: /root/egm_comprehension_6489_2748
verdict: GO
blockers: 0
---
The local evaluator leaves referenced files unread and preserves the existing decision types. Overlapping reasons to confirm one checkout produce one finding. A checkout followed by a restore retains two distinct findings, and denial takes precedence over approval. The test plan makes those distinctions measurable with inert command strings, expected decisions, gate names, finding counts and parser error checks. Paired ordinary cases check for unnecessary prompts.
