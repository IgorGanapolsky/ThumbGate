---
"thumbgate": minor
---

Doctor, `feedback_stats` and `self-update` now list every ThumbGate copy on the machine (the CLI on PATH, other CLIs, the global npm install, the hook runtime, pinned hooks, the MCP server that last started) and say when they run mixed versions. The MCP server records its own version at start so an agent can answer which copy is serving. Field report, 8 Dec 2026: CLI 1.90.8, global 1.90.4, latest 1.91.0, server version unknown.
