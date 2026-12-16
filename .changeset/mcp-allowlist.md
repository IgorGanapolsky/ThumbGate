---
"thumbgate": patch
---

MCP allowlist (#6353): list allowed MCP servers and tools in `.thumbgate/mcp-policy.json`, `~/.thumbgate/mcp-policy.json` or `THUMBGATE_MCP_POLICY`. Unlisted servers and tools ask (deny in strict mode, or with `"unknown": "deny"`); per-server `deny` patterns always deny; an invalid file asks. Strict mode with no policy file denies unlisted MCP tools that execute code.
