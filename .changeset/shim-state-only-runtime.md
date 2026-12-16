---
"thumbgate": patch
---

Hook shim: a runtime dir that holds only ThumbGate state files (active-project.json, statusline-context.json) no longer stops the first-run install. Before, the shim refused to install into any non-empty runtime dir, so with fail-closed by default every shell, write and MCP call was blocked with "gate runtime missing" even though the release channel was reachable.
