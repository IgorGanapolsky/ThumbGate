---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-03-one-key-approval-prompt.md
doc_sha256: 6196f489bbc601053268c970b4505200c4fdd82e05471b2a5c39a47a8a4dfe89
reviewer_run: a8a3f3ad5fe39c28f
verdict: GO
blockers: 0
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

B1 fixed in code and design step 2 (one prompt carries every gate's text; two-gate test). M1 accepted fail-closed with reasoning. M2 enumerated (sequence guard is read-only; duplicates change reports, not decisions). M3 fixed (`additionalContext` carried). N1 fixed; N2 sync path tested; N3 documented; N4, N5 addressed in steps 5 and 6. Re-reviewed by a new adversarial subagent (round 2, below).

# Adversarial review (round 2, new subagent, doc sha256 6196f489…)

Round 1 (run ab2c30e1f589f5dc7, doc sha256 f5b8bffb…, NO-GO, 1 blocker) findings all confirmed resolved: B1 fixed and tested through gate-check and sync `run`; M1 fail-closed acceptance holds (with two approval gates only the innermost re-run finalizes, so a reservation is used once); M2/M3 enumerated and fixed; N1-N5 addressed.

## Findings (as reported)

- Blocker: none.
- Major M-A: gate ids are not unique (`loadGatesConfig` does not dedupe); the re-run skips every approval gate with the id, so an owner's same-id approval gate is approved unseen. Fix: set aside one instance; test a duplicate id in extra-gates; correct the uniqueness claim.
- Major M-B: `isAutonomousRun()` only reads `THUMBGATE_AUTONOMOUS`; a Claude Code run in CI or a schedule, or `auto` mode, may answer the ask without a person. Fix: correct the description, treat CI as not prompting, drop `auto` until shown.
- Nit N-a: the self-protect ask cannot appear in the re-run. N-b: the outer ask drops the first gate's reasoning. N-c: more tests (additionalContext, single reservation use, lesson deny wins). N-d: comment that re-run output is JSON. N-e: the tinyNature file is private.

VERDICT: GO. BLOCKERS: 0.

## Resolution

M-A fixed (one instance set aside per id; test with an owner copy). M-B fixed (`auto` and CI excluded; test; description corrected). N-a and N-d fixed; N-b, N-c, N-e accepted as recorded in the doc.
