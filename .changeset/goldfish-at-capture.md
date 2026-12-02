---
"thumbgate": minor
---

Capturing feedback now runs the same Goldfish check as `thumbgate lesson-goldfish` on the new lesson. When a fresh session could not use it as written (it points at the chat, is too thin, or its fix just repeats the mistake), the capture result says so while the writing session still has the context to fix it: a `goldfish` field in the result, its own text block in the MCP `capture_feedback` reply, and a line in `thumbgate capture` output. Warn only: the lesson is saved either way.
