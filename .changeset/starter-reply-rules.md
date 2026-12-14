---
"thumbgate": patch
---

The Stop hook now ships three starter rules that users otherwise save by hand: a score reported next to a loosened rubric, asking what we are working on without reading anything first, and an outside action ("I sent", "I uploaded") claimed in a turn that ran no tool call. They are soft reminders for the next turn, never a block. Covered by `tests/starter-reply-rules.test.js` in the field-report suite.
