---
"thumbgate": patch
---

token-shunt gate: stop denying bounded reads. `~` and `$HOME` paths are expanded before sizing the file, `head -60` / `tail -60` count as bounded like `-n 60`, and an unknown file size is now a warning instead of a deny.
