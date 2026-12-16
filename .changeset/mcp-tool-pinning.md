---
"thumbgate": patch
---

MCP tool pinning (#6405): `thumbgate mcp-pin` stores a SHA-256 of each MCP tool's name, description and input schema (stdio and HTTP servers from .mcp.json, .cursor/mcp.json, ~/.claude.json, ~/.cursor/mcp.json) and flags poisoned descriptions; `thumbgate mcp-pin --check` records drift. The hook (tg-sec-mcp-pin) denies a changed, newly added or poisoned tool until the person re-pins or trusts it, and asks on a tool its pinned server did not expose. Only the person pins.
