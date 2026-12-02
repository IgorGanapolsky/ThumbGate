---
"thumbgate": minor
---

The Claude memory tool handler is now also an MCP tool, `claude_memory`, so Claude Code, Cursor and other MCP clients can keep notes in `/memories` with ThumbGate's checks (paths stay under `/memories`, secrets redacted, sizes capped, learned rules shown read-only). Off by default: set `THUMBGATE_MEMORY_TOOL=1` in the ThumbGate MCP server's `env`. Notes are stored in the project's `.thumbgate/memories` (or `THUMBGATE_MEMORY_DIR`). Local stdio only; the hosted `/mcp` endpoint never lists or runs it.
