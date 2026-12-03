---
"thumbgate": patch
---

New opt-in, warn-only check for risky package installs. Set `THUMBGATE_RISKY_INSTALLS=1` and ThumbGate warns (never blocks) when an agent installs from a git URL, web address or archive file, points npm or pip at a non-public registry or index (dependency confusion), turns on install scripts for every dependency, or installs system-wide with sudo or `--break-system-packages`. Lookalike package names and `curl | sh` were already flagged by built-in checks.
