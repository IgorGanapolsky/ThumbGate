---
"thumbgate": minor
---

Add `npx thumbgate unblock`: shows which gate or thumbs-down hold is refusing calls and the exact command to clear it, releases holds (`unblock holds`), and grants a time-boxed, audited override for one gate (`unblock <gate> --reason "..." --ttl 1h`, max 24h, `--revoke` ends it early). An override now turns that gate into a warning even under strict mode or `THUMBGATE_HARD_BLOCK_GATES`. Catastrophic, secret and self-protect gates are refused. New `thumbgate-unblock` skill, and an agent rule to use it instead of asking a person.
