---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-29-shell-word-expansion.md
doc_sha256: fe4ca0fdf97bee485aef558a7a8bed80fcad258f0bde08f10a4417b86ef00a63
reviewer_run: a5b123c34a282a9bf
verdict: GO
blockers: 0
---

# Comprehension review (final text)

What this proposes: braces and ranges are expanded once, in the parser the baseline and `simpleCommands` share,
following bash's quoting rules, with limits that fall back to asking. `<` input to reader commands is judged.

Clarity notes, none blocking: the empty-result rule is dense; tier and mode names are not defined here; the reason
for the `<` change is brief; the list of constructs outside the scope is open-ended.
