---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-14-learned-warning-human-reason-budget.md
doc_sha256: 9a5932007d92c8e2d7b743ab2a8cc5bf18a98b146aab0cdec2800aa2b3b93999
reviewer_run: a8ca3de3e2c50aae2
verdict: NO-GO
blockers: 1
---

# Comprehension review (round 1): NO-GO

Restatement by the reviewer: quote only reasons from human feedback; build the message within a 290-character budget, shortening reason then command to 40-character floors so the closing quote and "Ask them first." survive the engine's 300-character clip; update the demo.

## Blocker
1. The budget leaves the mode note out of the sum, so the guarantee cannot be checked from the doc. Fix: state that clipWarning keeps the first 299 characters and the mode note is appended after the message, show the full sum, and test the final clipped output.

## Major
2. "Count growth" contradicts the test plan (the count is rebuilt with the message).
3. The arithmetic behind "the floors always fit" is unclear: the four kinds are not listed, there is no exact worst case, and "plus 3" is unexplained.
4. Shortening the command may break readers that parse `action: "<command>"` from the message.
5. The rollout calls old messages "only wording", but #6320 messages may already carry wrong attribution, and the refresh path is not explained.
6. The demo adds the reason with no budget, so it could diverge from the engine.
7. Terms used without definition: agent-arm benchmark, command group, humanCount, describeAsFlagged, mode note, refresh path, built-in gate, #5119, said()/lastWhy/SAID, /agent-bench.

## Nit
8. `context` vs `cmd`. 9. Two descriptions of the shortening order. 10. Whether the CI area list will cover this file. 11. Explain #5119 in Risks.

## Resolution
Open. The design is being reworked: see adversarial.md. A new comprehension run will review the revised doc.
