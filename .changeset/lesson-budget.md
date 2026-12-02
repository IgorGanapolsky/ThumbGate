---
"thumbgate": minor
---

One budget for lesson text across every hook (#5623). A lesson already shown in a session is not shown again by another hook (the plugin hook, `gate-check`, the prompt hook), lesson text is capped at 1,200 characters per call and 24,000 per session (`THUMBGATE_CONTEXT_BUDGET`, `off` to turn off), and after a compaction the session can see its lessons again. Refusals and gate warnings are never trimmed. A replay modelled on the reported session (673 blocks, about 228,000 characters) shows 97% less text with every matching lesson still shown once. Lines that point into a folder under your home that no longer exists are dropped, and `thumbgate lesson-drift` / `lesson-consolidate --apply` now catch lessons that send agents to such a folder (#5624).
