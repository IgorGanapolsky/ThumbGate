---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-06-retire-contributor-pr-dispatch.md
doc_sha256: dfbb8b5140dd4dc90402d74353ca9558b0b1966d98a3a913db2a242244c32ce6
reviewer_run: /root/adversarial_repeat
verdict: GO
blockers: 0
---

The re-review confirmed that the checked-in rules and expected checks have no legacy dependency, and verified the steward's two loops, default-branch dispatch and control-label cancellation. Its Major asked the plan to describe the existing trust boundary: the gate reads policy from main and runs fork-head code in a test job inheriting workflow permissions. The final design now records that behavior. It also calls for fresh-head verification and explains the effect of historical failures. Updating the operations guide's description of the two existing loops is follow-up documentation.
