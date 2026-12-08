---
"thumbgate": patch
---

The PreToolUse hook now checks MCP tool-call arguments against the tool's inputSchema before the safety and learned-rule layers. It covers ThumbGate's own tools and any server listed in the optional THUMBGATE_MCP_SCHEMA_CACHE file, and skips silently otherwise. Mismatches warn with [GATE:schema]; with THUMBGATE_STRICT_ENFORCEMENT=1 they deny.
