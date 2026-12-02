---
"thumbgate": minor
---

Claude's memory tool is easier to try and its use is countable. `npx thumbgate init --memory-tool` turns on the `claude_memory` MCP tool in the project's `.mcp.json`, and `init` asks once (y/N) on a real terminal; `--no-memory-tool` skips the question, and re-running `init` keeps the setting when it refreshes the launcher. The README and a new learn page carry a copy-paste Messages API loop that uses ThumbGate as the `memory_20250818` backend, and a test runs that snippet as pasted. Each memory command now sends one anonymous ping per process (command name and `sdk` or `mcp`, never a path or text) through the existing CLI telemetry, so `THUMBGATE_NO_TELEMETRY=1`, `DO_NOT_TRACK=1` or `createMemoryTool({ telemetry: false })` turns it off; the hosted telemetry summary reports memory-tool installs by command and surface.
