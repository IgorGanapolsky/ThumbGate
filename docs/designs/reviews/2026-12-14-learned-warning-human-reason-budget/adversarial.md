---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-14-learned-warning-human-reason-budget.md
doc_sha256: 9a5932007d92c8e2d7b743ab2a8cc5bf18a98b146aab0cdec2800aa2b3b93999
reviewer_run: a36cdb98544b3c49e
verdict: NO-GO
blockers: 2
---

# Adversarial review (round 1): NO-GO

## Blocker
- **B1.** Filtering by row is not the same as quoting only typed text. After a bare 👎, scripts/feedback-loop.js (bareRatedThumb, ~1645-1652) stores whatWentWrong = 'The reply to "<request>" was thumbed down: <agent reply>' on a reviewOrigin:human row that passes isCountedHumanFeedback. The one-tap reasonNote and distillation.inferredFields.whatWentWrong have the same problem, and for generic prompts context is replaced by ratedContext. Fix: record a typedReason at hook capture only when the prompt is not generic; have personReason read only that field; test that a bare 👎 yields no reason.
- **B2.** scripts/cloud-rules-export.js clean() clips at 240, and its count-stripping regex only matches at the end of the string. It also commits gate.message, now carrying the person's typed words, to .claude/rules/thumbgate.md and AGENTS.md by default, against its "lesson prose only with --include-lessons" rule. Fix: export reason-free text, or include the reason only with --include-lessons; strip the count wherever it sits; raise the limit; add an export test with a reason.

## Major
- **M1.** The reason is shortened before the command, but the agent already has the command. Shorten the command first.
- **M2.** "The demo already clips at 300 like the engine" is false: the demo clips GATE + ' WARNING: ' + message, the engine only the message. Clip only the message part, and test a 100-character reason.
- **M3.** The Risks section leaves out who can write "The person said" text: an MCP capture_feedback call marked reviewOrigin:human with the tag user-prompt-thumbs (adapters/mcp/server-stdio.js ~1214), and team-rules pushes to teammates (scripts/team-rules.js:611). Fix: rely on a hook-only typedReason, and drop or attribute the reason in team pushes.

## Nit
- **N1.** The real worst-case fixed text is 115 characters, plus 80 for the floors, giving 195, under 290; the stated reason for the margin is wrong.
- **N2.** describeAsFlagged rewrites "blocked" inside the person's quote.
- **N3.** The greedy incident regex at auto-promote-gates.js:218.
- **N4.** shorten() can split surrogate pairs.
- **N5.** The existing unit test builds rows with no reviewOrigin and the stale changeset needs updating.
- **N6.** The benchmark figures disagree and 6/30 vs 3/30 is not significant (Fisher p≈0.47).
- **N7.** History-sync and legacy .sh capture rows hold typed text but are excluded.
- **N8.** The message is rebuilt on every pass, and a gate loses its reason when its human row ages out.

## Resolution
#6320 was reverted in PR #6321 (it shipped in GitHub release v1.101.2). The design will be reworked around a hook-captured typedReason that never leaves the machine through export or team sync, then reviewed again by new comprehension and adversarial runs, with readiness last.
