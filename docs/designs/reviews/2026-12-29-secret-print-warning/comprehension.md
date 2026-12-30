---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-29-secret-print-warning.md
doc_sha256: 8676a7df1343e081a1d3ea0196e915da05601d9e2d4b084f898cccfb524beb1d
reviewer_run: ab0d29311b2e41548
verdict: GO
blockers: 0
---

# Comprehension review (first revision of the doc)

The reviewer read only its persona and the doc.

## Blockers

None.

## Major

1. The effect of `warn` was not stated: whether the command still runs, who sees the text, and when. **Resolved:** "Proposed design" now states it for default and strict mode.
2. `tg-sec-credential-store`, `tg-sec-exfiltration` and `secret-egress` were not defined, and "the two conditions" was unclear. **Resolved:** design item 5 and plan step 2.
3. Being last in `default.json` protects deny rules only if nothing loads after it. **Resolved:** the declarative gate was replaced by an advisory applied after every check.

## Nit

1. "secret-named" and "secret word" not tied to the name list. 2. `SSH_PUBLIC_KEY_RE` read as already existing. 3. The 50-case round has no link. 4. Test paths were shorthand. **Resolved:** 1, 2 and 4 by rewording; 3 kept, the cases use fake values and are not committed.
