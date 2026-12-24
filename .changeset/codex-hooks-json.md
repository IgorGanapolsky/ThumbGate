---
"thumbgate": patch
---
Codex: `thumbgate init --agent codex` now writes the hooks to `hooks.json`, the file Codex reads, honors `CODEX_HOME`, and tells you to run `/hooks` once to trust them. Before, the hooks went to a file Codex ignores, so checks never ran inside Codex. A custom `CODEX_HOME` is now detected and its hook files are protected from agents, a hook table that is not ThumbGate's is left alone, a failed setup exits with an error, and removing ThumbGate now also takes out the Codex hooks and MCP server.
