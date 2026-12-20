---
"thumbgate": patch
---

Close `--help` bypasses in the agent self-unblock check: `thumbgate unblock <gate> --reason --help`, and `--help` chained with `&&`, `;`, `| sh` or `$(...)`, no longer count as read-only help, while plain `thumbgate unblock --help`, `-h`, `help`, list and dry-run stay allowed. Adds regression tests for the Kiro hook-config read and unblock-help false positives and the 60-minute bare admin-override window.
