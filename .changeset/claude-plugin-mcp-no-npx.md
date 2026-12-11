---
"thumbgate": patch
---

Claude Code plugin: the MCP server now runs from the plugin's own files (`node ${CLAUDE_PLUGIN_ROOT}/bin/cli.js serve`, the same way its hooks run) instead of `npx thumbgate@latest`, so installing the plugin no longer depends on the npm registry.
