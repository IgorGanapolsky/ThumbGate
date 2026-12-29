---
"thumbgate": patch
---

`thumbgate init --agent claude-code` now changes nothing when the ThumbGate Claude plugin is already installed. The plugin ships the same hooks and MCP server, so wiring them again made every command checked twice and registered the tools under two names. Set `THUMBGATE_INIT_WITH_PLUGIN=1` to wire them anyway. Existing settings are never edited.
