---
"thumbgate": patch
---

The hosted dashboard now counts the same thumbs as the status line. The device stamps its own verdict (the one counter) on each pushed row, so legacy MCP captures the machine counts are no longer dropped from the account. The status line, `thumbgate stats`, the MCP `feedback_stats` tool and the dashboard name their scope the same way (this project, this machine, account) and print what was left out.
