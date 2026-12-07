---
"thumbgate": minor
---

`npx thumbgate blocks --notify` posts new blocks once to an incoming webhook (`THUMBGATE_BLOCK_WEBHOOK`: Slack, Discord, Teams or any https URL), so a team hears about a block without opening a report. It sends gate ids, tool names, counts and open or closed only, never the command; `--dry-run` shows the message and sends nothing.
