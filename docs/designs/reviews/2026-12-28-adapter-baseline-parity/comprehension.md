---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-28-adapter-baseline-parity.md
doc_sha256: 5d42a26a1fa664943d764767fc15551ce02276a79895e8831d525b9312ea1875
reviewer_run: a1782648dec69fd7b
verdict: GO
blockers: 0
---
# Comprehension review (round 3 of the doc; rounds 1 and 2 also GO with no Blocker)

Reader paraphrased every section. No Blocker. Majors raised and how they were resolved in the final text:
1. Gate id contradiction (`shell-too-many-possibilities` vs `code-mode-too-many-calls`): fixed, Detailed step 3 now names `code-mode-too-many-calls` and says why it differs.
2. Self-protection and `SHELL_MUTATION_RE` undefined: a glossary paragraph now defines them.
3. Where person overrides apply, and which hosts have prompts: glossary and Plan item 2 state it (Freehand, Pax, Kiro apply them through `finalVerdict`; the SDK does not).
4. Undefined terms (Freehand, Kiro, Cursor, holds, self-unblock, guard tampering, block log): glossary added.
5. Unbounded code-mode time: the doc states the worst case (about 30 s at the measured rate), that Pax's own timeout rule is unchanged, and that a deadline is a follow-up.
Nits (test expectations, 50 distinct vs 51 calls, escapes, success measure) were addressed in the test list and Rollout text.
Verdict: GO
