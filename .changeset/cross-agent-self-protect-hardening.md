---
"thumbgate": patch
---

Harden cross-agent config, MCP-pin, and git-hook self-protection (`AGENT_CONFIG`/`PROJECT_AGENT_CONFIG` cover Kiro hooks/MCP and `.gemini/config/hooks.json`, `.thumbgate/mcp-pins.json` upgraded to unconditional `deny` under `self-protect-config`, and `.githooks/*` gated alongside `.git/hooks/*`).
