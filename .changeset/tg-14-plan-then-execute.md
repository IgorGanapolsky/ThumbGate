---
"thumbgate": patch
---

Add TG-14 plan-then-execute check in `scripts/plan-gate.js` and wire it into `scripts/gate-check-core.js` to warn via `additionalContext` when a task edits 3+ distinct files without a stated plan.
