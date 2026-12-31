---
"thumbgate": minor
---

Auto-classify read-only vs state-mutating third-party MCP calls (`classifyMcpTool` fail-closed + `mcp-pin` annotation caching/drift detection) and gate mutating calls on pinned or configured servers behind a session-scoped exact-input approval (`thumbgate mcp-approve`, `tg-sec-mcp-mutating`) with full 4-layer store and CLI self-protection parity (#6740).
