---
"thumbgate": minor
---

`set_task_scope` takes an optional `allowedSystems` list of MCP servers (for example `["Slack", "Gmail"]`). While that scope is active, calls to any other `mcp__<server>__` tool are denied under the gate `task-scope-system-not-allowed`; ThumbGate's own tools and built-in tools are unaffected. Without the list, behavior is unchanged. A session with no supplied id now keeps its scope per project (repository), so the stdio server and the hook read the same scope; sessions in one checkout share it, and setting `THUMBGATE_SESSION_ID` in both keeps them apart.
