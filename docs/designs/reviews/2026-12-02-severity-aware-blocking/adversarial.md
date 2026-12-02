---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-02-severity-aware-blocking.md
doc_sha256: fb2a8657303d5e539e83e70a618c86e540588eea856291714d6114d7d3d37617
reviewer_run: aa9f70c6a36cb8440
verdict: GO
blockers: 0
---

## Round 2 (re-audit in a new subagent, rev 2b)

The reviewer checked each round-1 claim against the code. It confirmed B1 and B2 resolved: the critical force-push regex matches the key text `git push --force origin` and not `--force-with-lease`, and `cd /repo` is moderate. It also confirmed M1, M3, M4 and M6. It found no Blocker.

**Major (all resolved in rev 3)**

1. Thumbs-downs that are not direct still counted toward the threshold. **Resolved:** `qualifyingCount` counts only thumbs-downs whose own direct command has this exact key (test "only the direct one blocks").
2. High keys are the routine form of the program, so a block after two thumbs-downs would stop normal pushes and deploys. **Resolved:** only critical keys take the fast path; high stays on the repeat rule. This is a non-goal, and a test covers it.
3. The blocked agent could produce the override that demotes the block, and the false-positive rows never expired. **Resolved:** overrides do not demote a severity block (a noisy backtest still does), false-positive rows count for 90 days, and an override test was added.
4. The block lapses after the window, and the cadence claim was wrong. **Resolved:** the lifetime is stated and the cadence sentence corrected.

**Nit (resolved in rev 3)**

1. The release condition now includes `repeats < 3`.
2. The `env` trade-off is reworded.
3. The capture note reads the stored `threshold`.
4. "Removes only the severity fast path" is stated.
5. The changes ship together.
6. The rollout dry-run count goes in the PR.
7. A Goals and non-goals section was added.
8. Refspec and `git -C` were added to the commands that do not qualify.
9. The message uses the qualifying recent count.

Verdict: GO

## Round 1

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

Round 1 verdict: NO-GO (reviewer run ad883e2c86650fbc4, doc_sha256 9b783eae6772cb1027efbd416fdb582fe998e6f0d775a26ed0b953ec992d99f9).
