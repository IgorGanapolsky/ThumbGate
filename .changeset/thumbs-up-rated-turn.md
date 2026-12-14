---
"thumbgate": patch
---

A thumbs-up now rates the message the person typed instead of a subagent hand-back or hook message, and credits the work that turn did instead of ThumbGate's own `capture_feedback` tool (14 Dec 2026 field report, thumbs-up learning 31/100). Agent and hook messages are folded into the turn they arrived under; ThumbGate tool calls are dropped from the rated turn, from holds and from approvals. Covered by `tests/thumbs-up-rated-turn.test.js`.
