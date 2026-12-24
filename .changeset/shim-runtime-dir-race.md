---
"thumbgate": patch
---

Fix "release channel build not installed" on the first command after a fresh `init`: if another process creates an empty `~/.thumbgate/runtime` while the ~20 s channel install runs, the shim now replaces it instead of discarding the finished install and pausing retries for 60 minutes.
