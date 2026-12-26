---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-25-codex-judging.md
doc_sha256: 5d5093620f5a8d0a243eadd483745f34fa4c1d085af5deb83394e41920427a47
reviewer_run: abb5a044acf3714fe
verdict: GO
blockers: 0
---

# Comprehension review (document only)

**Restatement:** ThumbGate misjudges Codex: file edits (`apply_patch`) go unchecked, unsupported answers such as "ask" let the call run, and hook files are under-protected. The plan turns a patch into per-file `Edit` judgments, converts "ask" to a refusal for Codex, extends self-protection, and points hook commands at the installed release. Hook writing and repair come in a second pull request.

## Findings and how each was resolved

No Blocker.

*   **Major 1: every "ask" conversion depends on `turn_id`, with no source.** The document now cites the hooks page, which lists it as a Codex-specific `PreToolUse` field, and says it has not been run against a live Codex yet.
*   **Major 2: the source-checkout launcher gap is worse than "one gap" suggests.** Delivery section now says what is affected.
*   **Major 3: what the time-budget floor does with a many-file patch.** Corrected: the budget cannot interrupt the per-file loop.
*   **Major 4: direct engine callers get the combined edit.** The document now says what content rules see there and that Codex hooks do not call the engine that way.
*   **Major 5: "judged as the original call" for unreadable patches was unclear.** Rewritten.
*   **Nits:** deletes and moves, and whether an override can lift a self-protect refusal, are now stated. Undefined terms were left as they are.
