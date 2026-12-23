---
"thumbgate": minor
---
Antigravity CLI: in the default warn mode, the model now sees ThumbGate's warning. Antigravity drops the reason of an allowed call, so the warning was lost. `thumbgate init --agent antigravity` now also adds a `PreInvocation` hook (`thumbgate antigravity-notes`), which hands the warning to the model before its next step, once. The flagged command has already run by then; `THUMBGATE_STRICT_ENFORCEMENT=1` stops it instead. Run init again to add the hook to an existing setup.
