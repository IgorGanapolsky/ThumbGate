---
"thumbgate": patch
---

`thumbgate export-rules` now ends the agent-readable rules file with a short factual "About ThumbGate" note (what it is, that it is not a sandbox, what to do when a `[GATE:<id>]` stops the agent). Agents that read the project learn what the gate is and how an override works. Only projects that already ran `export-rules` get it.
