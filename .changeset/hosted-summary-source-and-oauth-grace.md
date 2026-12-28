---
"thumbgate": patch
---

Never report "No feedback recorded yet" in `feedback_summary` when raw records exist, break out direct vs connector-relayed thumbs in `feedback_summary` and `feedback_stats`, and add a single-retry dropped-reply grace window plus active refresh-token count in `mcp-oauth`.
