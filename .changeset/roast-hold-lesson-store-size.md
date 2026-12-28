---
"thumbgate": patch
---

Field-report fixes: a thumbs-down whose rated reply cannot be read now holds nothing (set THUMBGATE_HOLD_UNATTRIBUTED=1 for the old latest-action hold); saved lessons scrub person-only CLI commands (including `node bin/cli.js` forms) while keeping trailing instructions intact; `thumbgate doctor` (text and `--json`) warns when a store is over 200 MB or hits the walk cap and points `thumbgate compact --dir=...` (with `--apply` to archive) at that exact store without deleting anything. Adds regression coverage pinning local `pkill`/`nohup` dev-server restarts as non-exfiltration alongside real secret leaks, plus a design note documenting the prompt-hook owner-order decision.
