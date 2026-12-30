---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-29-shell-word-forms.md
doc_sha256: a4218346412c7294d72275d56e59efb342d7f7202daae778bffd82b83a246cb2
reviewer_run: a279ca5759a2a49e4
verdict: GO
blockers: 0
---

# Comprehension review (the reviewer read only the document and its persona)

An earlier round (run a1de5496b7bbe9c4c) said NO-GO: the draft did not separate empty from unknown words, and took the
wrong value for `readonly`. Both were fixed before this review. The design was narrowed again afterwards.

## Blockers

None.

## Major, and how each was resolved

1. Replacing a stored literal value could loosen a verdict, and the last word was not used. Resolved: today's analysis
   is unchanged; the second reading uses the last word (`readonly`: the first).
2. Which values extra loop texts take, and what the cap of 16 counts. Resolved: the cap and extra texts are gone.
3. Where the text read for item 4 starts. Resolved: "read from the `{`".

## Nits, and how each was resolved

- "Words after it" against "all leading words": that item was replaced.
- Exhausted expansion budget: the item is left as written, stated.
- Terms and the `{a,}` sentence: the sentence was removed.
- Full dangerous commands for forms 1 and 2: given in the test list.
