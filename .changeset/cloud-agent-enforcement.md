---
"thumbgate": minor
---

ThumbGate now enforces in cloud agents, not only on the laptop. `npx thumbgate cloud-setup` wires the user-level Claude Code hooks (gate-check, thumbs capture, session start) for Claude Code cloud sessions and Claude project threads; run it from the cloud environment's setup script. `--cursor` writes a project `.cursor/hooks.json` for Cursor cloud agents, and this repo now ships one. A thumbs-down typed in a cloud chat is captured in that session and holds the action at once; with `THUMBGATE_API_KEY` set it is also forwarded to the hosted store, which the laptop pulls with `sync-hosted`. New warn-only check: a public social post with no hashtags or no link gets a warning before it goes out (`THUMBGATE_SOCIAL_POST_CHECK=0` turns it off). Catastrophic commands and secrets still block; everything else warns.

Microsoft Teams messages sent through the Graph API (agent tools, MCP servers, curl or the Graph cmdlets) now get a warning before they go out, naming a missing @mention tag or link. Never blocks; `THUMBGATE_TEAMS_SEND_CHECK=0` turns it off.

Cursor now hard-denies catastrophic commands on `preToolUse` too, the way Claude Code's PreToolUse does. The desktop
install and the Cursor self-heal add a `preToolUse` entry (`cursor-pretool --shell-only`), so existing Mac installs pick
it up on the next MCP server start; cloud agents' committed `.cursor/hooks.json` gates Shell and hosted MCP calls there.
