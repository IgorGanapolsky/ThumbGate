---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-06-retire-contributor-pr-dispatch.md
doc_sha256: dfbb8b5140dd4dc90402d74353ca9558b0b1966d98a3a913db2a242244c32ce6
reviewer_run: /root/comprehension_repeat
verdict: GO
blockers: 0
---

The reviewer understood the sequence: GitHub rejects the trigger before job evaluation, the steward dispatches the gate for eligible forks, and rollout verification needs fresh PR activity. Two Majors asked the design to identify both steward loops and their selection rules and to specify which policy sources, check names and observable dispatched run prove the change. The updated design now identifies the routine label loop, rules endpoint, config and names, and the ship gate run event and target. The final text also links the required design stamp and reference to their policy.
