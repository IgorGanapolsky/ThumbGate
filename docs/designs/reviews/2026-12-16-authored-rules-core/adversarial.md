---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-16-authored-rules-core.md
doc_sha256: 90e03b29294e9885abea2a78388dc226b4277de12d364e6836ded05422f44f4c
reviewer_run: /root/egm_design_6466_90e0
verdict: GO
blockers: 0
---
The design reviewer reported no blockers. Two majors identified a ledger overflow check after replacement and a timing fixture whose extra parent rule and broad denial assertion could conceal an unrelated failure. The revised design checks the limit inside the lock before publication, preserves the prior snapshot and calls for a second project at the boundary. The timing test starts empty, verifies the saved count and identifies the matching slow rule on both calls. A nit about lock naming prompted use of the actual writer lock.
