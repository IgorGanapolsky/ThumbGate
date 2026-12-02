---
"thumbgate": minor
---

Claude Code auto mode fit. Anthropic made auto mode the default for new sessions on Pro, Max, Ultra and Team plans, and in auto mode it sets aside allow rules broad enough to run arbitrary code (like `Bash(python:*)`) so those calls still reach its classifier. ThumbGate now does the same: with 👍 auto-approve on, a learned approval for an interpreter or one-off package runner (python, node, bash, npx, uvx, `npm exec`, `uv run`...) is left to the auto-mode classifier instead of skipping it. Other modes keep the approval. `thumbgate doctor` gains a "Claude Code auto mode" section (also in `--json` as `autoMode`): whether your mode is pinned or auto mode is turned off, broad allow rules that auto mode sets aside, and whether ThumbGate's auto-approve can skip the classifier.
