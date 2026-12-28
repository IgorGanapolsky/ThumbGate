---
"thumbgate": patch
---

Guard: reading a git persistence setting (`git config --get core.hooksPath`, `--list`, a lone key) is no longer refused; setting, adding, unsetting or editing it still is.
