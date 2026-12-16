---
"thumbgate": patch
---

Backups beside a hook (`hook.py.bak-DATE`, `.orig`, `~`) are no longer blocked as agent-config rewrites, and editing a hook script you own now asks for your approval instead of refusing outright. The settings file and ThumbGate's own hooks stay blocked, and the block message now says how to approve it yourself (run the command in your own terminal, in Claude Code type `!` before it).
