---
"thumbgate": minor
---

One thumbs-down from a person on the command its rated turn ran now makes a learned rule that refuses the next run of that command (it took two). The new rule is still regression-tested against past safe calls first and drops to a warning if it would have blocked them, and `thumbgate unblock <gate>` still turns it into a timed, logged warning. Rules learned from the agent's own mistakes still need three.
