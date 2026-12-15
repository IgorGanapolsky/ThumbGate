---
"thumbgate": patch
---

Fail closed by default (#6338): when the gate runtime is missing, `gate-check` exits 2 so Claude Code blocks shell, write, edit, fetch and MCP calls; read-only tools (Read, Grep, Glob, LS, WebSearch, TodoWrite) still pass so the agent can report the repair. `THUMBGATE_FAIL_MODE=open` restores fail-open.
