---
"thumbgate": patch
---

Session start re-checks pinned MCP tool definitions in the background (`thumbgate mcp-pin --check`, detached) and reports drift already recorded, so a tool description or schema changed between sessions is caught before the first MCP call. Off with `THUMBGATE_MCP_PIN_SESSION_CHECK=0`.
