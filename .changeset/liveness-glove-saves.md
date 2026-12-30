---
"thumbgate": minor
---

ThumbGate can now show it is alive: a red or green glove and a "Stopped N risky commands this week, and each block stood" line at session start (blocks that were overridden or re-run and allowed are not counted), plus a read-only `thumbgate saves` command. Every effect is optional and on by default. `thumbgate liveness off` (or `THUMBGATE_LIVENESS=0`) turns them all off, `thumbgate liveness saves off` turns off one, and with them off the session-start text is exactly what it was before. No gate decision reads these settings.
