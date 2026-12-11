---
"thumbgate": patch
---

Doctor now recognizes a Claude Code plugin install. When the ThumbGate plugin is enabled, its hooks and MCP server count as wired, so `/thumbgate-doctor` reports READY instead of telling plugin users to run `npx thumbgate init` or add a `.mcp.json` entry.
