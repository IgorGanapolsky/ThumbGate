---
'thumbgate': minor
---

Anonymous usage pings are now off until you turn them on with `thumbgate telemetry on` (or `THUMBGATE_TELEMETRY=1`). `thumbgate telemetry status` shows the state, `thumbgate telemetry off` turns it back off, and `THUMBGATE_NO_TELEMETRY=1` or `DO_NOT_TRACK=1` still win over everything. Every sender (CLI ping, activation events, first-block events, update check, feedback ping) reads one shared answer.
