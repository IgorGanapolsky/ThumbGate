---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-30-agent-server-exposure-warn.md
doc_sha256: e1441bf60abc5457068f18fd5e9d3ef9e8c77ea07b5317ce38147f5bb092a86c
reviewer_run: a0054b00865ba45fa
verdict: GO
blockers: 0
---

## Comprehension review, round 3 (`egm-comprehension`)

Verdict GO: 0 blockers, 2 majors, 5 nits. A fresh reader could paraphrase the whole document. Two earlier rounds (runs a060cc0d391b58282 GO with 5 majors, a47460f8c44100e3f NO-GO with 4 majors) drove the rewrites of the risk wording, the pattern appendix, the strict-mode terms and the review rule.

Majors (accepted, recorded): the once-per-session display cap means the agent sees only part of the warnings, while the noise count counts every match; and the review process leans on a scheduled run that is not in the repository. Both are stated in the document as accepted limits.

Nits (accepted): the second advisory is not marked unverified as clearly as the first; the probe case list lives in the test file; the sentence about a quoted loopback value reads confusingly; the implementation-status paragraph sits at the end; some project terms are defined by listing.
