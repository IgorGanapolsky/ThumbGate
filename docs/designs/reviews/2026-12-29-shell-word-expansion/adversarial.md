---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-29-shell-word-expansion.md
doc_sha256: b288384beffbdca2e44452c983ad73b52d37f5b7acd8777d50dea733fd51c2e8
reviewer_run: adc6583c91d0d4022
verdict: GO
blockers: 0
---

# Design critique (final text)

Static review; tests and timings not run by the reviewer. No blockers.

Earlier rounds' fixes checked: the assignment scan is linear; quoted dots do not make a range; huge range endpoints
leave the word as written and range size is capped; every context copy, including the install-script and git-hook
ones, shares one work budget; no unbounded path was found; no realistic command was found that the change newly lets
through; reader `<` targets are judged.

Non-blocking:
1. An over-limit brace in a written `package.json` install script lost its catastrophic tier (fixed after this review;
   the comprehension review confirms it).
2. The range step was not length-checked like the endpoints (fixed after this review).
