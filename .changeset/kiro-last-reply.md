---
"thumbgate": patch
---

Kiro: a new Agent Stop hook (`thumbgate kiro-remember`) keeps the end of the agent's last reply, so a typed thumbs up or down is saved with what it rated instead of only "thumbs up". Re-run `thumbgate init --agent=kiro` to add the hook. Needs Kiro to include the reply text in the Stop payload; stores nothing otherwise.
