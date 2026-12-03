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
Run subagent:a0985faccde0084eb, doc_sha256 8c5ed3d398fea9a1f4b25de32bf59bfb9ac403d8169142a5bc23c8e88a5708fc, verdict NO-GO (1 blocker), resolved in drafts 3-4.

# Comprehension review (Goldfish), round 1 on draft 1

Verdict: NO-GO, 1 blocker.

Blocker
- B1. "Storm is active" and how long blocking lasts are undefined: the doc says observe returns a storm only when the
  cooldown allows an alert, which contradicts "any later call in the window that trips a gate while the storm is
  active is denied". Fix: define active as "in-window counts still at or above thresholds; cooldown limits only the
  warning line", return { active, alert }, add a test that a later tripping call inside the cooldown is denied in
  blocking mode and a clean call is allowed.

Major
- M1. Who sees the warning (agent vs person vs operator) is not stated.
- M2. "strict mode" undefined.
- M3. "law 12" undefined.
- M4. "context budget" undefined; "not swallowed" claim depends on it.
- M5. How the false-fire rate is measured and what "low" means is not stated.

Nit
- N1 real upper bound of re-alerts (doubling); N2 name lastAlert/lastAlertCount fields; N3 out-of-range config
  behavior, non-configurable constants; N4 signatures differ between sections; N5 typo "keeps an allow an allow";
  N6 undefined terms (warnGateOf, countWarnLines, gate-stats, recordWarnOnlyFire, token-shunt, Elephant);
  N7 link the 1 Dec cut; N8 say where gate-check-core runs and where sessionId comes from; N9 blocking-mode reason
  text and whether recordWarnOnlyFire is called.

Resolution: all addressed in draft 2 (see adversarial/readiness rounds); re-review requested on draft 2.
