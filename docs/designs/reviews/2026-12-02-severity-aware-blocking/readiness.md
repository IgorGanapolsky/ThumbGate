---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-02-severity-aware-blocking.md
doc_sha256: 79dcf75c6e6f55162da650b14e88559a468d00e176f692538e459e39484a88e8
reviewer_run: ab587ba67b6800658
verdict: GO
blockers: 0
---

## Round 2 (new subagent, rev 3, the final text)

The reviewer read the doc, both adversarial rounds, the six linked code files and the working-tree implementation and tests. It confirmed that every round-1 readiness finding (B-1, M-1 to M-5 and the nits) and every adversarial Blocker and Major is resolved in the doc, matches the code and has a test.

**Blocker:** none.

**Major**

1. A severity block that reaches 3 or more thumbs-downs could not be released and kept `promotedBy: 'severity'`. Overrides therefore never demoted it, contrary to doc Plan 6 ("still blocks under the repeat rule, as it does today"). **Resolved in code, to match the doc's stated meaning:** when such a block no longer qualifies for the fast path, it is relabelled `promotedBy: 'repeat'` with the repeat message, so override demotion applies again. Test: "a severity block that reaches 3 thumbs-downs and loses the fast path becomes a repeat block". The doc text was not changed, so this is not re-reviewed.

**Nit**

1. The release cause strings are not listed in the doc. The four strings are in code (lesson-to-check.js). Not changed.
2. Re-enabling a released check deletes `releasedAt`, and the doc does not say so. Not changed.
3. The stored `severity` reads "moderate" for keys the register rates high. The field means "fast path or not", and `threshold` is the deciding field. Not changed.
4. Claim-complaint text uses the first non-empty field among `context`, `whatWentWrong` and `promptText`. That is the intended order. Not changed.
5. The sibling-evidence paths (a recent false-positive row, a noisy stored backtest) had no tests. **Resolved:** a test was added. The capture-note strings are still untested.
6. The Cadence section omits `clairic-lesson-extract.js`. It is a full run with `release` defaulting to true, which behaves like the daily cycle. Not changed.
7. There was no exact dry-run command. The PR body gives it.

Verdict: GO

## Round 1 (reviewer run a5568f10f52320f36, rev 2b, doc_sha256 fb2a8657303d5e539e83e70a618c86e540588eea856291714d6114d7d3d37617): NO-GO

- Blocker B-1: `failedCommand` is also a last-call field. Resolved in rev 3: it counts unless the thumbs-down is a claim complaint.
- Majors, all resolved in rev 3:
  - M-1: release flip-flop between the fast path and the daily run. Fixed with `release: false` on capture.
  - M-2: an acceptance removes only the fast path. Now stated, with a test.
  - M-3: the count included thumbs-downs that were not direct. Fixed with `qualifyingCount`.
  - M-4: the capture note could be wrong. It now reads the stored `threshold`.
  - M-5: the check record fields were unspecified. Plans 7 and 8 now list them.
- Nits resolved as listed in rev 3.
