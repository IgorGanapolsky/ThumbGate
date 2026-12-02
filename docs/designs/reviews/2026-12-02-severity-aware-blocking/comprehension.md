---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-02-severity-aware-blocking.md
doc_sha256: 9b783eae6772cb1027efbd416fdb582fe998e6f0d775a26ed0b953ec992d99f9
reviewer_run: a7febe63e2cfeb005
verdict: GO
blockers: 0
---

The reviewer read the persona and the doc only (it ignored the injected project instructions). It restated the change correctly: the number of thumbs-downs needed to block becomes 1 for a critical command, 2 for a high one and 3 for the rest; severity comes from the command text only; severity blocks keep every repeat-rule safeguard; there is a dated acceptance per key and an environment switch per machine.

**Blocker:** none.

**Major**

1. `commandKey` was never defined, and it was unclear whether severity is decided per command or per key. **Resolved:** the doc defines the key with examples and decides severity per key, from the most severe thumbed-down command that has that key.
2. Severity used `headCommand` but the acceptance used `commandKey(stripCdPrefix(...))`. **Resolved:** both now use `stripCdPrefix` first; the doc states that the key is built from the first command, after leading `cd` steps, which is the same one the severity patterns see.
3. The retroactive effect at rollout was implied but not stated. **Resolved:** a Rollout section says that existing thumbs-downs count, but only those inside the register's 30-day window.
4. Where and how to write an acceptance was not shown. **Resolved:** the doc gives both file paths and a sample entry.
5. Config shape names were mismatched (`commandPatterns` vs `patterns`), and a missing tolerance would produce NaN. **Resolved:** the doc explains that `loadTolerance` compiles `commandPatterns` into `patterns`, and a missing or invalid tolerance falls back to `REPEAT_BLOCK_MIN`.

**Nit**

6. Register terms were undefined. **Resolved:** a one-line glossary was added.
7. "Capture fast path" was not explained. **Resolved.**
8. The meanings of "override" and "fire" were not given. **Resolved:** the existing definitions are cited.
9. The `measuredNoisy` threshold was not stated. **Resolved:** 50 or more scanned calls, at least one match and 2% or more false.
10. References had no links. **Resolved:** paths were added.
11. Whether the message count is dynamic was unclear. **Resolved:** the message uses the real count.
12. What changes in the scorecard was not said. **Resolved:** row 2.2.3/2.2.4 is named.
13. The Status line was ambiguous. **Resolved:** it was reworded.

Verdict: GO
