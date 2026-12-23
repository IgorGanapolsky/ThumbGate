---
"thumbgate": patch
---

Field-report fixes: a thumbs-down whose rated reply cannot be read now holds nothing (set THUMBGATE_HOLD_UNATTRIBUTED=1 for the old latest-action hold); saved lessons no longer tell an agent to run person-only commands such as `thumbgate holds release`; `thumbgate doctor` warns when the store is over 200 MB and never deletes anything. Adds a design note for how the owner's chat order releases a hold without letting an agent forge it.
