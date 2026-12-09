---
"thumbgate": patch
---

The MCP server now deletes the per-session lock files of processes that no longer exist when it starts, so they stop piling up (a field report counted 240).
