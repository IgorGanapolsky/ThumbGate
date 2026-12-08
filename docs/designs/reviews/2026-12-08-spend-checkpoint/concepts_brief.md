# Concepts brief: one-time spend checkpoint

Idea (from a study of how an agent platform pauses long tasks): pause an agent task once when its cumulative spend crosses a threshold, ask a human Continue or Stop, and never ask again for the same task after Continue.

Assumptions (no human available, answered from the repo): ThumbGate already has per-purchase requisitions (scripts/financial-control-plane.js) but no per-task cumulative checkpoint. Phase 1 is a pure library plus CLI with its own state file; it is NOT wired into any hook or gate. Wiring is a separate design.

Concepts: task, cumulative spend (USD, integer cents), threshold, state (running, paused, continued, stopped), decision (allow, pause, deny).
Out of scope: pricing models, real payments, hook wiring, dashboard.
