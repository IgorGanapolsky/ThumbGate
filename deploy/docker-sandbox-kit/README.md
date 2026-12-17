# ThumbGate Sandbox Kit for Docker Sandboxes

**Docker isolates the machine. ThumbGate governs the actor's decisions inside it.**

Docker Sandboxes (`sbx` / `sbx+`) provide three essential pillars for 24/7 autonomous agents:
1. MicroVM host boundary
2. 24/7 cloud compute
3. Built-in open-weight inference

This kit adds the **4th pillar — deterministic decision-level guardrails inside the sandbox**. Even inside an isolated microVM, an autonomous agent with git credentials, staging database access, or cloud tokens can still force-push `main`, drop a table, exfiltrate `.env` secrets, claim a deploy succeeded without health checks, or repeat past mistakes.

## Supported Agents
- Claude Code (`THUMBGATE_SANDBOX_AGENT=claude`)
- Codex (`THUMBGATE_SANDBOX_AGENT=codex`)
- Hermes (`THUMBGATE_SANDBOX_AGENT=hermes`)
- OpenCode (`THUMBGATE_SANDBOX_AGENT=opencode`)

## Default Sandbox Policy
- `THUMBGATE_FAIL_MODE=closed` — errors or timeouts never silently allow risky commands
- `THUMBGATE_THUMBS_DOWN_BLOCKS=1` — learned corrections block repeat mistakes automatically in unattended runs
- `THUMBGATE_NO_TELEMETRY=1` — zero external telemetry from the enforcement path

## Quick Verification
```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force origin main"}}' | thumbgate gate-check
# -> "permissionDecision":"deny" ([GATE:force-push])
```
