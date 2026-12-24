---
"thumbgate": patch
---

Add strict repository-root hash isolation keys to `.thumbgate/` rule stores and expand deterministic cross-agent `export-rules` compilation across Claude Code, Cursor (`.cursor/hooks.json` and `.cursor/rules/thumbgate.mdc`), Codex (`AGENTS.md` and `.codex/rules/thumbgate.md`), and advisory-only MCP payloads (`thumbgate-mcp-advisory/1` and `gate_check` metadata).
