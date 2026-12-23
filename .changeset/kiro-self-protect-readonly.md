---
"thumbgate": patch
---

Allow read-only inspection (`ls`, `cat`, `find -maxdepth`) of `.kiro/hooks` in `self-protect-kiro-hooks` (including when chained with unrelated commands like `tail | python3 -c` on another file) while still blocking mutations, redirects, interpreter writes to `.kiro`, and variable indirection (`H=.kiro/hooks; rm -rf $H`).
