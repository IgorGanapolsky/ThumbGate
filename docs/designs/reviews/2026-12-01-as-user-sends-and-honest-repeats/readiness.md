---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md
doc_sha256: 64b61df6d48966bff5f7d11121587e769ea227dd89cb4cba20240848469b6ef3
reviewer_run: subagent:a8be5d0c90d151c0e
verdict: GO
blockers: 0
---

# Implementation-readiness review (Goldfish)

Persona `vendor/elephant-goldfish-model/agents/implementation_readiness.md`, standard `resources/document_standards/feature-spec-standard.md`. Each pass is a new subagent with no conversation history, given the doc, the adversarial record (latest round GO) and the repository. The code was already written on the branch, so each pass checked the plan, files, tests, rollback and release steps against it. Reviewer wording is condensed, not changed in meaning.

## Pass 4: GO (0 Blockers) on doc_sha256 64b61df6… (revision 15, final text)

Adversarial rounds 8 to 12 changed the mention-only skip after pass 3, so new subagents re-checked each revision: revision 11 (`subagent:ad79284f1ae7a8c3b`), 12 (`subagent:a0c417a67202afd7e`) and 13 (`subagent:a5723d15ab4889c9c`) were all GO with Majors or Nits that the next revision fixed (round 8 and 9 test cases added to plan step 3, the Goals character rules, the files list naming `hasForeignShellHazard` and `QUOTED_CHAIN_CHARS`, the false-refusal trade-off). The final pass (`subagent:a8be5d0c90d151c0e`) read revision 15 and found the doc matching the code on every point: `Bash`-only skip, any backslash refused, no notes shortcut, `command` and `originalCommand` judged separately, the `outbound-email-send` notes skip limited to `Bash`, and the round 11 tests.

| # | Severity | Finding | Resolution |
|---|---|---|---|
| N1 | Minor | Goals and the false-refusal trade-off do not list "no backslash" or say "shell calls only". | Follow-up; design steps 138-139 are exact. |
| N2 | Nit | Steps 2 and 7 still give backslash reasons that step 1 now pre-empts. | Follow-up; harmless. |
| N3 | Nit | A test comment still described the agreement check. | Fixed in the test file. |

## Pass 3: GO (0 Blockers) on doc_sha256 19ce55a2… (revision 10, stack PR 3)

A new subagent (`subagent:a7cda351f2257954c`) read revision 10 and the working tree of the parts 1-2 PR. It found the code matches the doc on every point checked and pass 2's follow-ups resolved, with two Majors in the new rollback text. Both were fixed, then the same reviewer re-read the Rollback section twice and returned GO with no new findings on the final hash.

| # | Severity | Finding | Resolution |
|---|---|---|---|
| M1 | Major | The new `listStores()` one-liner printed `[object Object]`. | Now `listStores().map((s)=>s.dir)`. |
| M2 | Major | Rollback still described one PR. | Per-PR and per-part rollback: parts 1-2 PR (touches no part 5 file, checked with git), #5530 via ce6762c. |
| N1 | Nit | A #5513 gate from guessed thumbs only gets no `humanCount`. | Stated; it keeps `hardDeny`, as before the change. |
| N2 | Nit | Part-1-only rollback named the condition, not the gate, and skipped tests. | Names `outbound-message-as-user` and the two tests. |
| N3 | Nit | "Or, if a full revert" was ambiguous; "the merge commit" unnamed. | Reworded; names ce6762c. |
| N4 | Nit | Plan step 3 wording (webhook "warns", floor check, state path) is slightly stronger than the tests. | Follow-up; behaviour unchanged. |

## Pass 2: GO (0 Blockers, 1 Major, 4 Nits) on doc_sha256 507a1efe… (revision 9, commit efe9daa)

Reviewer run `subagent:ace296540c5034d07`. It confirmed the pass-1 fixes M1, M2, M3, N4, N5 and N8 hold, and N7 holds for `satisfyGate`. It found the plan, files, tests and release steps match the code, and every design choice is written down. The doc was not revised after this pass, so the open items below are tracked as follow-ups rather than changed in the stamped text.

| # | Severity | Finding | Disposition |
| --- | --- | --- | --- |
| 1 | Major | The rollback restores part-5 files whole, but `dashboard.js`, `feedback-aggregate.js`, `statusline-human-counts.js` and `proof-scorecard.js` also hold part 3 and 4 code. | Follow-up: keeping parts 3 and 4 in those four files on a rollback is acceptable (typed-only counting and down text are honest numbers, not enforcement); a doc-only PR will say so. The privacy guarantee holds either way. |
| 2 | Nit | Plan step 9 names 11.60 MB; the test asserts 11.61 MB (measured 11,600,629 after rounds 4-7). | Follow-up wording; the test file is the source of truth. |
| 3 | Nit | If the registry module fails to load, three readers treat stores as not excluded; an unreadable `excluded-stores.txt` means no exclusion. | Accepted: the registry ships in the package and catches its own errors; a broken module fails the test suite. Follow-up to record it under Accepted trade-offs. |
| 4 | Nit | Rollback: gates from #5513 get `humanCount` on the next pass; the list command assumes a local install; one-thumb blocks in excluded stores stay. | Follow-up wording; the outcome is correct (older code re-upgrades from its own count). |
| 5 | Nit | Doc line 119 names `node scripts/gate-satisfy.js`; the gate message names `satisfy_gate` and `thumbgate satisfy`. | The code is right (round 2, M4); follow-up wording. |

## Pass 1: GO (0 Blockers, 3 Majors, 5 Nits) on doc_sha256 165f135f… (revision 8, commit 558e7dc)

Reviewer run `subagent:a84abf3bd042b5132`. Resolutions are in revision 9 (commit efe9daa).

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| M1 | Major | Reverting the PR would make older code read the excluded employer folder again. | Rollback now says not to revert part 5, how to revert parts 1-4, and a stop-gap for a full revert. |
| M2 | Major | Pending `.changeset/thumbs-down-loop-blocks.md` said two thumbs block; `one-thumb-blocks.md` says one. | Updated to one and listed under Files. |
| M3 | Major | Bar 1 success and the revert trigger were not pass/fail; sample rule differed from the decision record. | Day-30 success at or under 20%, not improved at or above 30%; same 20-command sample in both documents. |
| N4 | Nit | Plan step 2 omitted the `thumbgate/gate-state.json` self-protect patterns. | Named. |
| N5 | Nit | Rollback did not say how to list feedback directories or what happens to re-upgraded gates. | `listStores()` one-liner and the re-upgrade note added. |
| N6 | Nit | Package-size comment did not mention `gate-satisfy.js`. | Comment updated (and the limit raised to 11.61 MB). |
| N7 | Nit | `satisfyGate` ignored the caller's cwd; catalog exclusion fails open on a load error. | `satisfyGate` passes `cwd`; the load-error case is pass 2, item 3. |
| N8 | Nit | A changeset called the lesson-effect metric "the repeat rate". | Renamed. |
