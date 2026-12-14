---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-14-thumb-attribution.md
doc_sha256: fb66eb2d088a205b2b980d0339eda88d96e3911fdff4f7d38e8ac4d6e4f482fa
reviewer_run: a0096afb76a048316
verdict: GO
blockers: 0
---

Review of revision 3 (a committed revision of the doc). Findings copied from the reviewer's report; later revisions answered the Majors (fuller Terms, worked reported case, matching rule stated step by step, fallback rule in Plan step 1, accepted risks listed).

## What this proposes
When a person gives a thumbs-down (a "thumb"), ThumbGate currently holds the last non-read tool call recorded in the last 30 minutes, whatever the thumb was about. This caused a wrong hold on an unrelated shell function in a Teams field report. The design reads the "rated turn", meaning everything the assistant did since the previous prompt, from the session transcript. It holds a recorded action only if the rated turn ran the same tool and, for shell commands, the same acting words. If the turn ran no matching action, nothing is held. The confirmation line also names the first 100 characters of the reply the thumb attached to. If the rated turn can't be determined, the old "hold the latest action" behaviour stays.

## Findings

Major
1. Problem section, the report's causal chain. The text says the thumb was "about holding a Teams reply", yet ThumbGate held a "shell function that fixes @mentions". It never says how a Teams reply relates to that function, or whether the rated reply was a pure text reply. The claim "the rated reply ran no shell function and sent no chat message" is stated without evidence. A reader can't tell whether this design would have fixed the reported case.
2. Plan step 2, the matching rule is hard to follow: how "match" works after the hash suffix is removed (equality or the prefix rule); "a summary of 400 or more characters was cut, so it matches by tool name" reads as if any long command matches any shell action; "signature-less actions name more than one chatKey" is confusing. A short decision table or worked example would fix this.
3. Terms, `shellSignature` and "acting words" are never defined; the doc does not say what a signature looks like or what a "signature line" is, or whether `ranInRatedTurn` reuses `sameAction`.
4. Plan step 1 and Goals, the "unknown turn" fallback keeps the old behaviour, which is the reported bug. The doc does not say how often this happens or which agents provide which transcript path. Risks mentions a "2 MB transcript tail" never introduced. It is unclear whether a tail miss counts as unknown (old behaviour) or as no matching action.
5. Risks, the two-chat window: "turns most chat-post holds off in busy sessions" has no basis, and the "empty summary" for chat sends is asserted but not shown to follow from the `{ name, summary }` definition.

Nit
6. Plan step 3 says "when holds are off, no such claim is made" but not what is shown; `holdsActive` is defined only later.
7. "Strict mode", `thumbgate holds off`, MCP, "field report" and "usefulness 35/100" are not defined or linked.
8. The title says thumbs-down; the doc never says what a thumbs-up does here (non-goals say out of scope).
9. The status line points to the skill and a reviews directory with no gloss.
10. Plan step 3 has a wording slip ("when nothing is held, a reply is known and holds are active" reads like a condition list).
11. The test count (9) is stated twice and the test list is one dense run-on paragraph.
12. The Detailed Implementation Plan largely repeats the Plan; step 5 claims `applyThumbHold` is covered by `thumbs-down-loop-e2e` without saying which assertion.

No section was unparaphrasable. The Blocker bar is not met, though findings 1 and 2 come close for a reader new to the project.

Verdict: GO (no Blocker)
