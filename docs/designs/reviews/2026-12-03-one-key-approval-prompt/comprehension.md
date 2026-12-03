---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-03-one-key-approval-prompt.md
doc_sha256: f5b8bffbcc219b006a4141f84e6af3b6dfcbba7e390e9a9dfc0e4a5509a4502b
reviewer_run: aaa6f752fb995367f
verdict: GO
blockers: 0
---

# Comprehension review

The reviewer restated the proposal correctly: in strict mode an approval gate's held call becomes Claude Code's permission prompt only where `ownerSeesPrompt` holds; `askOwner` first re-runs the whole hook pipeline with that gate set aside and returns any deny from it; several approval gates nest into one ask; `THUMBGATE_APPROVAL_PROMPT=0` opts out.

## Findings (as reported)

1. Major: the stages the safety claim relies on (hard floor, sequence guard, lesson context, financial authorization, extra gates, memory guard, sentinel, broker receipt) are not defined. Fix: list the run*Core stages in order.
2. Major: the double-audit risk does not say whether stateful checks (sequence history, memory guard, broker receipts) also record twice. Fix: list each stage that writes state and whether a duplicate is safe.
3. Major: how `askOwner` decides the re-run "is a deny" is not named, nor which message wins if the re-run returns an ask from another path. Fix: name the field and the message rule.
4. Major: the exact prompt text for several approval gates is not given. Fix: give it and say whether it lists every set-aside gate.
5. Major: what happens after the person answers the prompt (approve, reject) is not stated. Fix: one sentence each.
6. Nit: tinyNature is not identified.
7. Nit: `posturedResult` is not defined.
8. Nit: the owner-override check in the gate loops is not explained.
9. Nit: the Codex review comment is not linked.
10. Nit: `later-block` fixture is not described.
11. Nit: `isAutonomousRun()` is not defined.

VERDICT: GO. BLOCKERS: 0.

## Resolution

Resolved in the revised doc (see its "Review resolutions" section): pipeline stages listed, state writes enumerated, comparison field and message rule named, prompt text given, approve/reject outcomes stated, nits clarified.
