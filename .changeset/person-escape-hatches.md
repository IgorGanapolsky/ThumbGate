---
"thumbgate": patch
---

The person's own escape hatches work again. A lone `thumbgate uninstall` (or a package manager removing thumbgate) now reaches the person as one approval prompt in Claude Code instead of a flat refusal, and a refused `break-glass` tells the person to type `break glass: <reason>` in chat or run the command in their own terminal. Agents still cannot switch ThumbGate off on their own: chained commands, kills, runtime deletes and bypass-permissions mode stay denied.
