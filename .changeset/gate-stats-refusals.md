---
"thumbgate": minor
---

`thumbgate gate-stats` now shows refusals and warnings from the project's decision log, per gate: "Refused (the tool call did not run)" and "Warned (the call ran with a note)", for the last 24 hours (`--hours N`) or one session (`--session <id>`). A gate's name inside lesson or warning text is a mention, not a refusal, and is never counted.
