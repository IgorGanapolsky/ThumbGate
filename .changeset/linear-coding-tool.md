---
"thumbgate": minor
---

New `thumbgate linear` command for Linear's "Work on issue" menu. `thumbgate linear install` writes the Custom script entry in `~/.linear/coding-tools.json` (it will not replace another tool's entry without `--force`). When you pick Work on issue > Custom script, `thumbgate linear open` looks up ThumbGate lessons that match the issue, puts them in front of Linear's prompt, and starts Claude Code (or `--agent=codex`, or `THUMBGATE_LINEAR_AGENT`) in the issue's work directory. The lessons are context; blocking still comes from the ThumbGate hooks in the agent.
