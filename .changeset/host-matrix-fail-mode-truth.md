---
"thumbgate": patch
---

The host enforcement matrix now reports what the fail-mode probes see today: Claude Code's gate-check denies a call it cannot read, and Cursor's plugin hook allows a harmless command when ThumbGate does not answer in its time budget while still denying catastrophic ones. The page, README block and docs/host-compatibility.md were regenerated, and the notes under each row follow the probe result instead of fixed text.
