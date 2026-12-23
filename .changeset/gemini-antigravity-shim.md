---
"thumbgate": patch
---

`init --agent gemini` and `--agent antigravity` now install the `~/.thumbgate/bin/thumbgate-hook` launcher their hooks call, so the force-push gate no longer fails with "No such file or directory" on a machine without a Claude install.
