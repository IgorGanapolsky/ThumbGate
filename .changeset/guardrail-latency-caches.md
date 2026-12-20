---
"thumbgate": patch
---

Speed up the PreToolUse guardrail hook: git queries are now cached within a single evaluation (cut git subprocess spawns on `git add .` from 73 to 3 and on `git commit` from 38 to 5), and self-protection, gates-engine and financial-control modules load lazily in the hook entry. Decisions are unchanged (0 diffs across 249 parity cases).
