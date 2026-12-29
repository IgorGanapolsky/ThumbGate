---
"thumbgate": patch
---

`thumbgate init` for Claude Code no longer adds a second copy of ThumbGate when the Claude plugin is already installed. The plugin ships the same hooks and MCP server, so wiring them again made every command checked twice and registered the tools under two names, which also meant a saved "always allow" covered only one of them. Init now prints that it skipped this and that it is not an error, leaves the plugin's hooks and the project `.mcp.json` alone, and still adds the two checks the plugin does not ship (the skill-shell check and the tool-result scanner). An installed but disabled plugin does not count. Set `THUMBGATE_INIT_WITH_PLUGIN=1` to install both on purpose.
