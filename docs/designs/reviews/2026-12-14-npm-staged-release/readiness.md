---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-14-npm-staged-release.md
doc_sha256: f06f892602a7508007030ed15326446cc632131217887c01ded3b2d11c5e4dd4
reviewer_run: /root/npm_ready_final
verdict: GO
blockers: 0
---

A failed-job-only rerun could have reused an earlier reservation. Rechecking the revised plan confirmed that first-attempt enforcement both before reservation and immediately before staging closes that blocker. Put the first check before the candidate tag too. The architecture addresses predecessor selection, out-of-order promotion, credential scope and same-ref races. The major testing recommendation is to exercise moved predecessors, archive digest mismatches and duplicate entries before any release write. Include explicit tests of those paths alongside the failed-stage-only rerun test.
