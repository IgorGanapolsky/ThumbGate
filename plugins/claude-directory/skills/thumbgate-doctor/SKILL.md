---
name: thumbgate-doctor
description: Check whether the hosted ThumbGate server is reachable from this plugin and report what that does and does not prove about local enforcement. Read-only, using the check_operational_integrity MCP tool only. Use when the user says "is ThumbGate wired up", "is the MCP server connected", or "why aren't my gates firing". Do NOT use to view rules (use thumbgate-rules), to view enforcement history (use thumbgate-blocked), or to capture feedback (use thumbgate-feedback).
---

# ThumbGate Doctor (hosted, read-only)

This plugin connects to the hosted ThumbGate server only. It runs no local commands,
installs nothing, and changes no configuration.

## Workflow

1. Call the `check_operational_integrity` MCP tool once.
2. Report plainly whether the hosted server responded and what the response says.
3. State the limit every time: a reachable hosted server does not prove a local
   PreToolUse hook is installed or that any local action would be blocked. Blocking
   requires a separately installed local hook and a matching deny rule; see
   https://thumbgate.ai/guide for that separate setup. Do not run, download, or
   instruct the user to run package code from this skill.
4. If the tool is unreachable or errors, say so, do not retry in a loop, and point
   the user to https://thumbgate.ai/support.

Details are in [references/wiring-checklist.md](references/wiring-checklist.md).

## Quality checklist

- [ ] I called `check_operational_integrity` now and reported its actual result.
- [ ] I did not claim local hooks, local stores, or local blocking were verified.
- [ ] I ran no local command and changed no configuration.
