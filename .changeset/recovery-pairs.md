---
"thumbgate": minor
---

ThumbGate now learns from the agent's own fixes, not only from thumbs. When a Bash command fails and a revised command works in the same session (`npm install` fails, `npm install --legacy-peer-deps` works), the pair is recorded locally with the person's prompt and the error. `thumbgate recovery` lists them and the fixes that recur across sessions as lesson candidates, and `thumbgate export-dpo --include-recovery` adds them to the DPO file. Every DPO pair now carries `metadata.edit` (the changed span and how big the change is). Recording never blocks and can be turned off with `THUMBGATE_RECOVERY_PAIRS=off`.
