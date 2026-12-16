---
"thumbgate": patch
---

MCP pinning review fixes (#6413): tool and server names are stored in prototype-free maps (a tool named __proto__ or constructor is just a name); a server name whose command or URL changed, or that two client configs define differently, is drift for all its tools; mcp-pin --check exits 1 when a server could not be read; a stdio server that ignores SIGTERM is killed (process group, SIGKILL after 1 s); THUMBGATE_HOTFIX_BYPASS keeps MCP pin and allowlist denials.
