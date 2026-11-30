---
"thumbgate": patch
---

Thumbs-down holds now refuse matching commands even when they start with `cd … &&` or carry a heredoc, and a hold on `git push origin` also holds `git push`. Plain GET/HEAD status checks no longer trip the network-egress warning, wildcard reads (`cat *.log`) never trip the read gate, and init/doctor repoint a ThumbGate status line that runs a deleted script.

Break-glass now also covers Bash rewrites of the agent's own settings file (`jq … > settings.json`, `cp`), not only Edit. `thumbgate doctor` flags a status line or hook running a different ThumbGate version than the CLI. `thumbgate stats` no longer prints an unmeasured "hours saved" estimate; it points to `thumbgate effect` instead.
