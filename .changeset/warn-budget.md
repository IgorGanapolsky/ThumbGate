---
"thumbgate": minor
---

Fewer warnings: each gate now warns once per session, and after 8 warnings the rest of the session is quiet (one note says so). Blocks are never affected, and every fire is still counted in gate stats and the audit trail. `THUMBGATE_WARN_BUDGET=off` shows every warning; a number sets the cap. The hook timing log now also records how many warning lines each call showed, so `thumbgate scorecard` measures warnings per session as the agent saw them.
