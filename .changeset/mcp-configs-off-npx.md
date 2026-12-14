---
"thumbgate": patch
---

The hook shim and the Claude skill, Cursor and Claude Codex bridge MCP configs no longer fall back to `npx thumbgate@latest`, which served the frozen 1.93.0 build. They run the installed ThumbGate or print the install-script command.
