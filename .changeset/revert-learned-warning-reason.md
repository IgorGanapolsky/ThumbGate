---
"thumbgate": patch
---

Learned-check warnings no longer quote a "reason" (reverts the change in 1.101.2). A review found two problems. After a bare thumbs-down, the quoted text could be the agent's own reply presented as "the person said". And the rules export (`.claude/rules/thumbgate.md`, `AGENTS.md`) and team sync could carry the person's typed words by default. A reworked design that records only text the person typed, and keeps it out of exports, is in review.
