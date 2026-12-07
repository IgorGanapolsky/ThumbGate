---
"thumbgate": patch
---

Add `thumbgate why-blocked`: explains the newest recorded block as a short, checkable trace (the rule, the exact text it matched and where, whether a separate checker agrees, and the next step), prints a receipt with `--json`, and re-checks a saved receipt with `--verify`. Report only; no gate changes.
