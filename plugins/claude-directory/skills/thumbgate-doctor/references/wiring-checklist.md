# Hosted connection checklist — reference

This plugin is hosted-only and read-only for diagnostics.

| Check | How | What it proves |
|-------|-----|----------------|
| Hosted server reachable | `check_operational_integrity` MCP tool | The hosted ThumbGate service responded |
| Rules readable | `prevention_rules` MCP tool (thumbgate-rules skill) | Hosted rules can be listed |
| Feedback record readable | `feedback_stats` MCP tool (thumbgate-blocked skill) | Hosted feedback totals can be read |

None of these proves a local PreToolUse hook is installed, a local lesson store
exists, or a local action would be blocked. Local enforcement is a separate setup
described at https://thumbgate.ai/guide. This plugin installs nothing, runs no
local commands.
