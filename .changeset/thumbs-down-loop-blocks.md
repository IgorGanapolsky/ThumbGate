---
"thumbgate": patch
---

Two thumbs-downs from the person on one command now block its next run by default. Only that gate blocks; other learned gates still only warn. An end-to-end test drives the real Claude Code hooks (PreToolUse and UserPromptSubmit) through the whole loop.
