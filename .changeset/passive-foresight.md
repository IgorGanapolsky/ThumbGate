---
"thumbgate": minor
---

Add `thumbgate foresight`: ThumbGate now learns from a project's own Claude Code sessions with no thumb needed. It reads failed commands, declined tool calls, reverts, corrections, person-made gate overrides and thumbs-down, and shows up to 3 foresight lines at session start for mistakes that repeated across 2+ sessions. Advisory only (no new rule, no model call, nothing in the gate path); `THUMBGATE_FORESIGHT=0` turns it off. `thumbgate foresight --eval` runs a walk-forward backtest that reports how many repeats were flagged before they recurred.
