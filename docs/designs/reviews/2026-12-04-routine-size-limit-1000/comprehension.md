---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-04-routine-size-limit-1000.md
doc_sha256: c540fbd39fa02d25531d32a4ce42509629dad418688dcfeee73a56a6f2c2c1b8
reviewer_run: a3ccf4e1a119c53a2
verdict: GO
blockers: 0
---

# Comprehension review

Fresh egm-comprehension subagent, persona agents/comprehension.md, no standard. Read the doc only and disregarded injected project instructions. It could paraphrase every section: raise autoMerge.maxChangedLines 600 to 1,000 so the gate matches the CLAUDE.md split rule; no gate code change; one doc sentence and the size tests change.

## Blockers

None.

## Majors (and resolution)

1. Whether needs-igor blocks a merge is stated two ways (lines 7/9 vs 31/11). Resolved: the Problem now says the gate's merge job only runs on an auto verdict, so a needs-igor PR waits for a manual agent merge; that manual step and the noise label are the cost.
2. The test does not pin the boundary (900 and 1,100 leave 901-1,100 unguarded; CLAUDE.md is never read). Resolved: the test now asserts maxChangedLines === 1000 and checks exactly 1,000 lines is auto and 1,001 is human. Risks reworded to say what the test guards and that CLAUDE.md wording is not tested.
3. "copy-only" is never defined. Resolved: one sentence defines copy-only PRs and the warning, and says the warning's trigger moves with this value.
4. Igor, the coordinator and igor-review are not introduced. Resolved: a short Context line names Igor as the repository owner, the coordinator as the project's lead agent relaying his rules, and igor-review as Igor's own hold label.

## Nits

1. Evidence is vague ("most"; 601-1,000 band not counted; 24 of 79 unaccounted; no target). Partly resolved: the doc says the band was not counted per PR and makes the success check concrete. Accepted that the baseline is approximate.
2. zero-threshold, Dependabot path rule, npm run claude:value not explained. Resolved with short glosses and the design-review-policy citation.
3. Test count baseline. Resolved: 20 tests after the change (one replaced, one added versus main's 19).
4. Exactly 1,000 lines unstated. Resolved: the Plan says a 1,000-line PR is routine and 1,001 is not.

VERDICT: GO
