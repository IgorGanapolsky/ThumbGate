---
"thumbgate": patch
---

New `npx thumbgate uninstall` (and `--dry-run`): removes ThumbGate's hooks, status line and MCP server entry from Claude Code and Cursor settings (user and project), keeps every other hook and setting, and lists `.thumbgate/` so you can delete your lessons yourself. An agent cannot run it: the self-protection gate now denies `thumbgate uninstall` from inside an agent, like `npm uninstall thumbgate`; a dry run is allowed.
