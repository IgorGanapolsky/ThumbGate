---
"thumbgate": patch
---

Security baseline: an alias defined in the same command no longer hides the real command (`alias rm=echo; rm -rf ~` is now denied), `GIT_WORK_TREE` picks the worktree for `git restore` like `--work-tree`, and `env cd`, `command -v cd` and piped or background `eval` no longer move later commands to another directory.
