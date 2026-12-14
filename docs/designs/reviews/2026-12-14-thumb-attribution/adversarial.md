---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-14-thumb-attribution.md
doc_sha256: e38262d8474389eb1b9cb0203aca6f499bc5d2ccfb9bf3d2be911a333b9e4707
reviewer_run: a21416c2a0e98dc09
verdict: GO
blockers: 0
---

Re-audit of revision 5 (a committed revision). Findings copied from the reviewer's report. Earlier rounds on revisions 1 to 4 had raised, and the design resolved or accepted: an empty-calls fail-open (fixed), tool-only turns (fixed), an inline-hash strip that erased discrimination (removed), read-only rated calls (ignored when complete), per-chat ambiguity (return null), a false confirmation line (reworded, holds-off aware), and a stale self-contradiction in Plan step 2 (rewritten). The three Majors below were answered in revision 6 (Risks bullet on long commands, Alternative 3 rationale, test description, injection wording).

Design critique of revision 5, re-audit. The design covers the problem, goals and non-goals, architecture, alternatives with concrete rejection reasons, and risks. None of the alternatives is rejected by citing a maintainer.

Claims that match the code: `ranInRatedTurn`, `ratedAttachment`, `holdsActive` and the `placeHold` filter match the Plan (tool name must match; inline-code hash kept in the signature comparison; a summary of 400 or more characters matches by tool name; a complete rated read-only shell call is ignored; two or more chats return null; no remaining actions return null). `applyThumbHold` matches Plan item 3 (transcript path from the payload, then `CLAUDE_TRANSCRIPT_PATH`, then `findTranscript`; any error leaves `ratedCalls` undefined; hold and no-hold messages match; a holds-off project prints nothing). The `transcriptPath` return exists. The 12-test count matches.

Blocker: none. No case where the design is wrong or contradicts itself in a way that breaks the stated goal.

Major
1. Risks, long-command bullet. The risk is understated: a long rated read-only shell command is never recorded as a holdable action, yet it matches by tool name and holds the latest unrelated recorded Bash action. A long `gh api` or `rg` pipeline is routine. Say so in Risks, or make a 400-character-or-longer summary match only when the recorded signature is also unverifiable; the stored command prefix follow-up would fix it.
2. Problem against the test list. The Problem says the rated reply "ran no shell function and sent no chat message", but test 11 calls the "rated reply sent one Teams message" scenario a replay of the reported case. Reword the test description; optionally add the true no-send case.
3. Alternative 3. The rejection reason is thin. State the real reason: holding nothing would remove the 25 Nov protection that stops the next post, and the design keeps it when the rated turn did the send.

Nit
4. A tool-only rated turn counts as known but has no reply; when it holds nothing nothing is printed. 5. The 100-character reply is cut mid-word. 6. The "same way" claim about hook output is unverified. 7. Test 12 overlaps test 9. 8. `ranInRatedTurn` is exported but not listed beyond the Plan.

Verdict: GO (no Blocker). Majors 1-3 are documentation or risk-statement fixes, not design errors.
