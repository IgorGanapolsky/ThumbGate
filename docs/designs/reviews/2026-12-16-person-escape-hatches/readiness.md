---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-16-person-escape-hatches.md
doc_sha256: b97f2a8cd1606ff5614dd926cea32823e21366712ba90743577c64639d4a5829
reviewer_run: ab8f8944b06d3a044
verdict: GO
blockers: 0
---

Final pass on the committed text. Two earlier readiness passes (runs a80c28e11be8d7b0b and ae5f673bfc38991c0) had no Blocker and asked for: an Accepted trade-offs section, wording that `ownerSeesPrompt` alone admits `auto`, a note that `--dry-run` never reaches the floor, exact test cases, and a description of the fixture and changeset. The reviewer confirmed all five are present, that the five regexes, the `matched.length === 1` condition, the 120-character cap on the trimmed command and both hints match the doc, and that the fixture session and `.changeset/person-escape-hatches.md` exist.

Blocker: none. Major: none.

Nits:

1. Step 3 says "deny" for some crafted commands where the test only asserts the result is never `ask` (the kill rule does not match every crafted shape, so the floor returns no decision). Left as is: the point of those cases is that the prompt never appears.
2. `bunx thumbgate uninstall` is forward-looking, because the kill rule does not match it today, and has no test.
3. The fixture covers the break-glass deny and a chained-uninstall deny; the lone-uninstall `ask` is covered by the unit tests.

VERDICT: GO
