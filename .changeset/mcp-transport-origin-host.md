---
"thumbgate": patch
---

The local HTTP MCP endpoint now follows the MCP Streamable HTTP security rules: when the API server is bound to loopback, /mcp answers 403 to a foreign Host header (DNS rebinding) or a foreign Origin. Hosted deployments keep Bearer-only auth and can opt into an Origin allowlist with THUMBGATE_MCP_ALLOWED_ORIGINS.
