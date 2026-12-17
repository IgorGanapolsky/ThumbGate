---
"thumbgate": minor
---

Add `thumbgate doctor --fire-test`: it runs each registered ThumbGate PreToolUse hook on a canary call and reports whether it denied (firing), allowed (silent) or failed to run (broken), instead of trusting that the settings file says the hook is wired.
