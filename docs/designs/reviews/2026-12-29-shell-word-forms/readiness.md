---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-29-shell-word-forms.md
doc_sha256: 898b21fa8303c666845b5ddef20635cdfc11352ad900d72dc12f9236c636671b
reviewer_run: a66ea3acae3d5dc86
verdict: GO
blockers: 0
---

# Implementation readiness review (static reading; nothing was run)

The three Major findings of the adversarial report are resolved in the document. The second analysis now always runs,
which supersedes that report's note on when it is skipped. An earlier readiness round (run a521555015553fea4) was GO on
a previous text; its notes were folded in before this review.

## Blockers

None.

## Major

1. One `readonly` test cannot pass as written: `readonly` keeps the first word, so the dangerous spelling is
   `readonly F=--{force,x}`. Resolution: the test uses that spelling and adds the other order as an allowed case.

## Nits, and how the code handles each

- Findings of the second reading are tagged `second`, so today's findings keep naming the rule.
- `pushWord` sets `cmd.braceName`; the first `$name{` position in a word is kept.
- The second reading gets its own item-4 budget.
- Assignments are read on the original text at executable offsets.
- An item that expands to no word is left as written.
- `$HOME` and `${HOME}` are replaced by `~` before expansion.
