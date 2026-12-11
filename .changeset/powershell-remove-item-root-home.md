---
"thumbgate": patch
---

Denies PowerShell `Remove-Item -Recurse` (and its `ri`, `rd`, `rmdir`, `del` and `erase` aliases) on a drive root, `C:\Users`, the home folder or a top-level home folder by default, the same as `rd /s` and `rm -rf ~`. A recursive delete of an ordinary folder still warns on every platform (AGENT-3842).
