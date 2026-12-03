---
"thumbgate": patch
---

`thumbgate init` now asks one optional question in an interactive terminal: "What would make ThumbGate Pro worth $19/mo to you?" Enter skips and it is never asked again. The answer goes out as an anonymous telemetry ping (install id plus the text). `npx thumbgate pro-ask` answers it any time. Never asked in CI, without a TTY, for Pro installs, with telemetry off, or with `THUMBGATE_NO_PRO_ASK=1`.
