---
"thumbgate": minor
---

Pydantic AI Pax support: `thumbgate pax-gate` is a `before_tool` hook for Pax's `.clai/settings.json`, and `thumbgate init --agent pax` wires it. Pax shell, file and code-mode calls go through the same gates as Claude Code: catastrophic commands and secrets exit 2 (Pax hands the reason to the model), everything else warns and runs. Pax calls count in `thumbgate scorecard`.
