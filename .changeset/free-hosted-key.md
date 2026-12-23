---
"thumbgate": patch
---

Add a free hosted key for the Claude connector. `npx thumbgate connect` asks thumbgate.ai for one free key per install and saves it to an owner-only file; `npx thumbgate init` now points to it. The key signs in to the hosted `/mcp` connector with 2 thumbs a day and read-only stats (capture_feedback, feedback_stats, feedback_summary). Recall and lesson search need Pro. Key requests are limited to 5 an hour per network.
