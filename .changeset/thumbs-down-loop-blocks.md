---
"thumbgate": patch
---

A thumbs-down from the person on one command now blocks its next run by default (one typed thumb since this release; see `one-thumb-blocks`). Only that gate blocks; other learned gates still only warn. An end-to-end test drives the real Claude Code hooks (PreToolUse and UserPromptSubmit) through the whole loop.
