---
"thumbgate": patch
---

Mark who gave a thumb. A thumb an agent logs with `thumbgate capture` (a shell with no terminal, or an agent runtime marker) is now stored as an agent row (`actor: agent`, `reviewOrigin: automated`, with its unverified agent identity) instead of looking like the person's own, and the capture output and `capture --summary` show the source. An agent logging the same sign in the same project within 10 minutes of the person's own thumb is not stored again, so one event is not counted twice. Also list `scripts/capture-budget.js` in the npm package files, which the hook time budget needs. Field report, 9 Dec 2026.
