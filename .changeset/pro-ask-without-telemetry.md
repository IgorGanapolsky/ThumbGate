---
"thumbgate": patch
---

Fix: the one-time Pro question no longer disappears now that usage pings are off by default. It is skipped only after an explicit no (`thumbgate telemetry off`, `THUMBGATE_NO_TELEMETRY=1`, `DO_NOT_TRACK=1`); the answer is the person's own typed message, sent once.
