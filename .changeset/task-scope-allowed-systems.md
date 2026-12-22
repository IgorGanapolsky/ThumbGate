---
"thumbgate": minor
---

`set_task_scope` takes an optional `allowedSystems` list of MCP servers (for example `["Slack", "Gmail"]`). While that scope is active, calls to any other `mcp__<server>__` tool are denied under the gate `task-scope-system-not-allowed`; ThumbGate's own tools and built-in tools are unaffected. Without the list, behavior is unchanged.
