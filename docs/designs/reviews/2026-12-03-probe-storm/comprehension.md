---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-03-probe-storm.md
doc_sha256: b8f91cdce9ac2bc40ccb14ab524c8c608ca9ba111ee8241ffd3355af9811a185
reviewer_run: subagent:af3eb962370c3d1b9
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish), round 2 on draft 3

Verdict: GO, 0 blockers. Round 1 B1 and M1-M5 resolved (active vs alert defined with a test, who sees what,
strict mode, law 12, context budget, false-fire bar of 20 reviewed fires under 10%).

Major
- M-A. Deny reason in code says "THUMBGATE_HARD_BLOCK_GATES or strict mode" (probe-storm-gate.js:165), which
  contradicts the doc and blocksByOptIn; the doc elided it with "...". Give the exact text; make the code match.
- M-B. gate-check-core's "ThumbGate warning (license, not blocked)" parses as gate id `license`, not
  `third-author-license`, so license warnings count toward a storm. Ignore `license` too, with a test.

Nit
- N1 warning text order differs; N2 deny + alert audits warn but skips recordWarnOnlyFire, say so; N3 the
  "at most 5 lines" bound holds only at the default threshold; N4 Elephant/Goldfish parenthetical; N5 give the
  real audit-trail path; N6 define "ask" and say it becomes a deny in blocking mode.

Resolution: see draft 4 and the code changes in the same commit.

## Round 1 (draft 1)
