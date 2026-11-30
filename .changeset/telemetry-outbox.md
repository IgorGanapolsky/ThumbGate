---
"thumbgate": patch
---

Pings sent from a process that exits right away (the upgrade line after a block, doctor, limit hits) are written to an outbox under ~/.thumbgate first and removed only after the server accepts them. A ping whose sender was killed or offline is retried by the next run, so the install funnel stops reading zero upgrade prompts.
