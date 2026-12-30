---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-29-shell-word-expansion.md
doc_sha256: fe4ca0fdf97bee485aef558a7a8bed80fcad258f0bde08f10a4417b86ef00a63
reviewer_run: a1614c7bd866e0eb4
verdict: GO
blockers: 0
---

# Design critique (final text)

Static review; tests and timings not run by the reviewer. No blockers: no realistic command found that the base
denied or asked about and is now allowed, expansion work is bounded, and no in-scope brace form was found that
reaches a protected path unjudged.

Nits: only the recursive-delete loop judges each distinct target once (`tee` and the reader loop still judge repeats,
deduplicated at the end); once the work budget is spent, later harmless brace words also ask.
