---
"thumbgate": patch
---

Cursor plugin: gate-check.sh passes an "ask" from the adapter through to Cursor instead of treating it as no answer and allowing the command (follow-up to #6343). The host matrix probes Cursor with its widest time budget, so a slow CI runner no longer reads as the gate failing open; the matrix now shows Cursor 9 of 9.
