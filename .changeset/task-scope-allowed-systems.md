---
"thumbgate": minor
---

`set_task_scope` takes an optional `allowedSystems` list of MCP servers (for example `["Slack", "Gmail"]`). While that scope is active, calls to any other `mcp__<server>__` tool are denied under the gate `task-scope-system-not-allowed`; ThumbGate's own tools and built-in tools are unaffected. Without the list, behavior is unchanged. Sessions with no supplied id now share one saved scope file, so the stdio server and the hook read the same scope; set `THUMBGATE_SESSION_ID` in both to keep sessions apart.
