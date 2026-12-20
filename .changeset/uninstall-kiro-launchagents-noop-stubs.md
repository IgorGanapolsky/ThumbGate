---
"thumbgate": patch
---

Upgrade `thumbgate uninstall` to remove Kiro hooks, MCP entries, and steering files (Finding 8), replace `~/.thumbgate/bin/thumbgate-hook` with an executable no-op exit-0 stub so running sessions never fail before restart (Finding 9), and remove ThumbGate-owned macOS LaunchAgents in one step (Finding 10).
