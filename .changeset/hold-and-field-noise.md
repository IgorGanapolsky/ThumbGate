---
"thumbgate": patch
---

Thumbs-down holds now refuse matching commands even when they start with `cd … &&` or carry a heredoc, and a hold on `git push origin` also holds `git push`. Plain GET/HEAD status checks no longer trip the network-egress warning, wildcard reads (`cat *.log`) never trip the read gate, and init/doctor repoint a ThumbGate status line that runs a deleted script.
