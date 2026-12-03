---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-03-one-key-approval-prompt.md
doc_sha256: f5b8bffbcc219b006a4141f84e6af3b6dfcbba7e390e9a9dfc0e4a5509a4502b
reviewer_run: ab2c30e1f589f5dc7
verdict: NO-GO
blockers: 1
---

# Adversarial review (round 1)

The reviewer confirmed that the re-run lets no later block, lesson deny or financial check through (any deny from the re-run wins; the skip is limited to `action === 'approve'`), and that hook input cannot set `approvedGateIds` (it comes from `runOptions`, spread after `hookAuditOptions(input)`).

## Findings (as reported)

- Blocker B1: a second approval gate is approved unseen. The re-run's "ask" counts as not-deny and the outer prompt carries only the first gate's message. Fix: combine the messages and test a two-approval-gate command.
- Major M1: the re-run consumes a single-use financial reservation before the person answers; a declined prompt burns it. Fix: preview flag, or document as a trade-off with a test.
- Major M2: stateful checks run twice (sequence state, recordStat, recordAuditEvent, Slack). Fix: enumerate and judge each, or add a dry-run option.
- Major M3: the re-run's warnings and lesson context are hidden in the prompt. Fix: carry `additionalContext` into the reason, or accept.
- Nit N1: the sync re-run drops `...runOptions`. N2: only the async path is tested. N3: in-process callers of `runAsync` can pass `approvedGateIds`. N4: recursion-bound and "nothing is loosened" claims need support. N5: rare-path claim unsupported; `auto` mode prompt not shown to work.

VERDICT: NO-GO. BLOCKERS: 1.

## Resolution

B1 fixed in code and design step 2 (one prompt carries every gate's text; two-gate test). M1 accepted fail-closed with reasoning. M2 enumerated (sequence guard is read-only; duplicates change reports, not decisions). M3 fixed (`additionalContext` carried). N1 fixed; N2 sync path tested; N3 documented; N4, N5 addressed in steps 5 and 6. Re-reviewed by a new adversarial subagent: see adversarial-round2 notes appended below when it returns.
