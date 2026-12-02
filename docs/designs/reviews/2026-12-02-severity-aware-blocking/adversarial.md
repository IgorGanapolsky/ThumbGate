---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-02-severity-aware-blocking.md
doc_sha256: 9b783eae6772cb1027efbd416fdb582fe998e6f0d775a26ed0b953ec992d99f9
reviewer_run: ad883e2c86650fbc4
verdict: NO-GO
blockers: 2
---

Round 1, first draft. The reviewer read the doc and linked code (lesson-to-check.js, risk-register.js, risk-tolerance.json, proof-scorecard.js, and feedback-loop.js:1450-1487).

**Blocker**

- **B1.** For `cd <dir> && <critical cmd>`, lesson-to-check keys on `cd <dir>`, because commandKey splits on `&&` before its cd strip. Severity read from the cd-stripped head would therefore block every `cd <dir> && …` call after one thumbs-down. **Resolved in rev 2:** severity is judged on the check's own key (`commandSeverity(check.key)`), so `cd /repo` is moderate. Test 3 checks that `cd /repo && ls` is not blocked. Fixing cd keying itself is listed as a rejected-for-scope alternative.
- **B2.** commandKey keeps 4 words, so `git push origin main --force` was judged critical while the block covered `git push origin main`. **Resolved in rev 2:** severity comes from the key text, which is exactly the family the pattern blocks. That key is high (threshold 2), and test 2 covers it.

**Major**

- **M1.** The fast path ignored a sibling's measured veto or demotion. **Resolved:** `siblingEvidenceAgainst` (demotedAt, a noisy stored backtest, or a false-positive log row) blocks severity promotion.
- **M2.** The `lastAction` fallback and Clairic-extracted commands could earn an instant block. **Resolved:** only a directly recorded command (`directCommand`) qualifies.
- **M3.** An acceptance or the env switch did not release an existing block. **Resolved:** the enabled branch releases a severity block to warn when it no longer qualifies, without demotion.
- **M4.** The acceptance key example was wrong, and the lookup is exact. **Resolved:** the example now uses the 4-word key, and per-key exact matching is stated.
- **M5.** No time window, and bare 2-word keys. **Resolved:** only thumbs-downs inside `windowDays` count toward a severity threshold, and keys need 3 or more words.
- **M6.** The capture message hard-coded 3; feedback-loop.js was missing from Files. **Resolved:** `blockThresholdFor` is used in the note, and the file is listed.
- **M7.** It was unclear how long an unbacked block stands. **Resolved:** the doc states the cadence (capture fast path plus the daily self-improve cycle).

**Nit**

- **N1.** Critical commands that cannot qualify are now listed as accepted trade-offs.
- **N2.** Warnings go to `summary.warnings`.
- **N3.** The policy is loaded once per run; the doc says so.
- **N4.** The free-plan slot behaviour is stated.
- **N5.** Reworded to "register behaviour does not change".
- **N6.** The false-positive row carries `promotedBy: 'severity'` (test 10).

Verdict: NO-GO (round 1). See adversarial-round2 in the readiness report and the re-review below.
