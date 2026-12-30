# ThumbGate in Google Antigravity

Install ThumbGate directly from GitHub as a native Antigravity plugin or standalone skills bundle:

```bash
agy plugin install https://github.com/IgorGanapolsky/ThumbGate
```

Or install individual Agent Skills (`skills/<name>/SKILL.md`) across Claude Code, Codex, Cursor, OpenCode, Antigravity, and Hermes:

```bash
npx skills add IgorGanapolsky/ThumbGate
```

## Surface & Tool Mapping

| ThumbGate Capability | Antigravity Surface |
| --- | --- |
| Pre-action guardrail checks (`gate_check`, `workflow_sentinel`) | Configured via ThumbGate MCP server (`thumbgate` in `mcp_config.json`) + local hook wrapper |
| Capture correction (`capture_feedback`, `prevention_rules`) | `/thumbgate:thumbgate-feedback` and `/thumbgate:thumbgate-rules` |
| Health & wiring doctor | `/thumbgate:thumbgate-doctor` |
| Unblock / scoped override | `/thumbgate:thumbgate-unblock` |
| Hosted read-only rules sync | `https://thumbgate.ai/mcp` (advisory MCP) + local `PreToolUse` enforcement where supported |

## Enforcement Boundary

- Local shell `PreToolUse` hooks enforce fail-closed decisions before commands execute on hosts with native pre-tool hooks (see [host matrix](https://thumbgate.ai/host-matrix)).
- Hosted MCP connections provide cross-agent correction memory and advisory policy lookup across Antigravity, ChatGPT, Claude, Cursor, and Codex.
