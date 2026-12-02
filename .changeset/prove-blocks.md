---
"thumbgate": minor
---

`thumbgate prove-blocks` re-checks every recorded block with a small checker that does not share the gate engine's code (the LCF / Isabelle kernel idea from Amazon Science's "Mathematical proof powered by AI, and no hallucinations"). A block counts as proven only when its rule's pattern, recompiled, matches the recorded command at a stated span. The report gives a proof rate, lists blocks that can no longer be re-derived (rule changed, command cut in the log), and flags proven blocks whose match runs across two separate commands as likely false blocks. Report only.
