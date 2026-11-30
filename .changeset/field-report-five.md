---
"thumbgate": patch
---

Field fixes from 2026-11-30:
- A thumbs-down hold on inline code (`python3 -`, `python3 -c`, a heredoc or a pipe into Python, `node -e`) now holds every inline form of that interpreter.
- A bare 👍 saves a reusable pattern: the approved request and answer are read from the Claude Code transcript.
- The person can approve a protected-file edit by typing `approve <file or glob>`; Claude Code auto mode refuses the agent-side approval tool.
- MCP wiring doctor no longer reports ERROR when ThumbGate is wired in `~/.claude.json`; `thumbgate doctor --fix` adds it to the folder's `.mcp.json` without overwriting other servers.
- Medium-risk workflow-sentinel warnings with no file at stake are kept in the journal instead of shown (`THUMBGATE_SENTINEL_VERBOSE=1` shows them).
