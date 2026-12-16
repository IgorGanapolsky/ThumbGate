---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-16-incident-gate-fixes.md
doc_sha256: 27486312d69dbff24d13d86875af102332bd058ea8191c753b9385065658f9d0
reviewer_run: /root/egm_design_6489_2748
verdict: GO
blockers: 0
---
The plan separates argument parsing from policy decisions, preserves denial precedence, and pairs each affected operation with an ordinary control. Counting one Git finding when force and scope overlap, then two for checkout followed by restore, directly tests the reported duplication. The package limits and rollback scope are explicit. Two additional assertions would improve confidence. Verify that a denial wins when an approval also applies, and distinguish the per-operation finding count from the final count after the evaluator collapses identical messages.
