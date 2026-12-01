---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md
doc_sha256: 19ce55a2819b58ce17c4291ee57969e9e9d404d69f003ea4c3b19339e01e8946
reviewer_run: subagent:a995e66853cd81e6b
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish, naive reader)

Persona `vendor/elephant-goldfish-model/agents/comprehension.md`, no document standard. One new subagent with no conversation history read only the design doc, revision 1 (committed as 2eb2003, doc_sha256 c688c386…). It found no Blocker: no section was impossible to paraphrase. Its findings and how each was resolved in revision 2 follow. The reviewer's own words are condensed but not changed in meaning.

## Reviewer's paraphrase (summary)

Five parts: a new hard-block gate `outbound-message-as-user` that an evidence file opens; the human thumbs-down threshold for a `hardDeny` learned gate goes from 2 to 1; counts use only typed thumbs with guessed ones reported as `guessedThumbs`; the repeat-miss metric matches by 3 or more shared words and reads the agent's own `store-mistake` rows; excluded folders are never read by the all-projects registry.

## Findings and resolutions

| # | Severity | Finding | Resolution in revision 2 |
| --- | --- | --- | --- |
| 1 | Major | The agent workflow for satisfying `outbound_send_evidence` is not given: which command or tool, where state is written, how the project is decided at satisfy time versus send time, and which `cwd` a relative path resolves against. | Glossary "Condition and `unless`" names `satisfy_gate` and `node scripts/gate-satisfy.js`, `gate-state.json`, and project resolution from the caller's `cwd`. Proposed design 1 says a relative path resolves against the satisfy call's `cwd` and is fingerprinted then (`satisfy_gate` now passes `cwd`). |
| 2 | Major | "Hold" is undefined, and its relation to the new threshold and to "go ahead" is unclear. | Glossary "Hold" defines `thumbs-down-hold`. Proposed design 2 gives the four-step sequence: thumbs-down, hold plus learned gate, "go ahead" releases only the hold, the next run is denied by the learned gate. |
| 3 | Major | "Repeat" names two metrics (bar 1 and the lesson-effect metric); Section 4 changes only the second while the success measure is on bar 1. | Glossary defines bar 1 and the lesson-effect metric separately. Part 4 is renamed "Honest lesson-effect metric". Goals give bar 1 its target and say the lesson-effect metric has no target in this change. |
| 4 | Major | "Threshold goes back to 2 for that project" has no mechanism. | Accepted trade-offs now say it is a manual follow-up PR under the owner's decision record, not an automatic per-project switch. |
| 5 | Major | Many project terms are undefined (outbound floor, posture, claim gate, Self-Harness stage 3, inert-prose check, canonical-retry pass, tenant-scoped, digest-bound approval, bars, specific tag or word). | New Glossary section defines each one. |
| 6 | Nit | Bar 3 has three names. | One name everywhere: "blocks later overridden". |
| 7 | Nit | Slack scope and Graph `replies` differ between Goals and Section 1. | Goals now list the same Slack methods and Graph paths as the pattern. |
| 8 | Nit | How the 16 terms are chosen, what the stop list holds, and which store "its own store" means. | Part 4 says the first 16 specific words in text order; Glossary lists `TEXT_STOP`; the store is the current project's feedback directory. |
| 9 | Nit | PR numbers are bare. | A "Pull requests cited" line summarises #5424, #5497 and #5513. |
| 10 | Nit | Rollback leaves one-thumb `hardDeny` gates in place without saying so. | Rollback section says so and gives a clean-up command; gates now record `humanCount` so it can find them. |
| 11 | Nit | Overview says "four things" then adds a fifth. | Overview says five parts. |

verdict: GO
blockers: 0


## Pass 2: GO (0 Blockers, 2 Majors) on doc_sha256 19ce55a2… (revision 10, commit 73312bc)

#5528 was squash-merged, so the revision pass 1 read (c688c386) is no longer in this PR's history. A new subagent (`subagent:a995e66853cd81e6b`) re-read revision 10 from scratch, paraphrased every part correctly and found no blockers.

| # | Severity | Finding | Resolution |
|---|---|---|---|
| M1 | Major | Rollback of parts 3-4 keeps typed-only counting in the four restored files without saying so. | Follow-up for the next doc revision; behaviour is honest counts, not enforcement. |
| M2 | Major | Mention-only rule 8 can be misread as "any program with a `-` option". | Follow-up; tests at plan step 3 fix the meaning (`printf` only). |
| N1-N5 | Minor | Parts 1-2 PR number; "Parts 1 to 4 need nothing more" wording; leftovers after part-1-only rollback; undefined terms; part 5 is a no-op without an exclusion list. | Follow-ups. |
