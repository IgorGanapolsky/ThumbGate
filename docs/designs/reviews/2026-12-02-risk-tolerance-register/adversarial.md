---
review: adversarial
reviewer: egm-design (fresh general-purpose subagent with vendor/elephant-goldfish-model/agents/design_critic.md)
doc: docs/designs/2026-12-02-risk-tolerance-register.md
doc_sha256: first draft (before resolution)
verdict: NO-GO
blockers: 2
---

Round 1 findings on the first draft, and how each was resolved in the revised doc and code.

**Blocker**

- B1. The broad-tag drop hides the most probable risk: a `secret-leak` tag on 25% of thumbs-downs would vanish. **Resolved:** tags in the critical or high lists are never dropped; every dropped tag is listed with its count (test "broad tags are dropped and listed with counts, but severe tags are never dropped").
- B2. "Controlled" if any one thumbs-down in a class is controlled gives false controls (one gated force push covering prose leaks; narrowed lesson-check patterns missing siblings). **Resolved:** coverage is judged per thumbs-down (linked enabled check, or the command matches an enabled check pattern or a hard-block gate); a class is controlled only when every row is covered; the report shows covered/total (test "control is per thumbs-down").

**Major**

- M1. A linked test is not a block and is trivially gamed. **Resolved:** only `lesson-checks.json` entries with status `enabled` and hard-block gates count; tests are reported as "tested".
- M2. Severity leaks across classes (a `secret` tag making `npm run build` critical). **Resolved:** tag class rated by its tag, command class by its commands; totals note that classes overlap.
- M3. `--strict` can never pass for tag-only classes. **Resolved:** owned, expiring risk acceptances (`class`, `reason`, `owner`, `expires`), shown in the report.
- M4. ReDoS from user regexes. **Resolved:** 200-char cap, nested-quantifier rejection with a warning, commands cut to 500 chars before matching.
- M5. Time-decay and not-counted rows can turn over into within. **Partly resolved:** a policy hash is printed. Sticky state and the not-counted total are recorded as accepted trade-offs.
- M6. Command source mismatch with lesson-to-check. **Resolved:** uses lesson-to-check `commandOf` (recorded, else extracted).

**Nit**

- N1 empty window: `pct: null` and "no evidence either way". Resolved.
- N2 duplicate ids: deduped on the (synthesised) id. Resolved.
- N3 locally disabled default gate: accepted trade-off, shared with scorecard bar 2.
- N4 score saturation: raw count is the tiebreak, now stated.
- N5 alternative "extend lesson-to-check": added with its rejection reason.

Verdict: NO-GO (round 1). See readiness.md for the re-review of the revised doc.
