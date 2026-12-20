---
"thumbgate": patch
---

Kiro PreToolUse bridge fails open (exit 0) when the ThumbGate runtime is missing, while real denials still exit 2; `thumbgate uninstall` removes Kiro hooks, MCP entries, steering and ThumbGate LaunchAgents, leaves exit-0 stubs for running sessions, and says to restart Claude Code, Cursor and Kiro. The "logged, not blocked" override notice now prints once per gate even when the host sends no session id.
