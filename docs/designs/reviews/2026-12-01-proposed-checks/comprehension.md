---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-01-proposed-checks.md
doc_sha256: b8bb3d4452956c6bf3e96f935a67a7dfd1019c9d9b22a8ced998b16e765f2e14
reviewer_run: a28953a3d3b23b043
verdict: NO-GO
blockers: 1
---

# Comprehension review, round 1 (draft 1)

Findings as reported by the reviewer, condensed. The resolution for each one follows.

1. **Blocker.** The "why this can't weaken anything" paragraph contradicts Goal 3 and the first non-functional requirement. A security-scan warning that would have been returned on its own becomes an attachment to the tail warning. The doc also doesn't say where the security scan runs.
2. **Major.** The promotion denominator is stated two ways: routine calls in the Overview, all scanned calls in Terms. CUJ 2 mixes them. "Routine call" depends on the pattern being tested.
3. **Major.** "Store" and the feedback directory are undefined, so the reader can't tell whether the CLI, the cycle and the hook use the same file.
4. **Major.** An on-demand `thumbgate improve` contradicts "a later scheduled run".
5. **Major.** Goal 6 ("can't edit the file directly") promises more than the Risks section admits.
6. **Major.** There is no way to withdraw a check, free a slot or reuse a rejected id, and it's unclear whether `unblock` applies.
7. **Major.** The `evaluateGates` snippet is incomplete, and "retry" is undefined.
8. **Major.** Components are named without a definition: memory guard, sentinel, broker receipt, brand hook, law 12, safety-boundaries, `tenantDataScope`, posture, lesson context, financial authorization.
9. **Major.** Hook-time timeouts on inputs missing from the corpus never lead to rejection. `timedOut` is undefined.
10. **Nit.** The latency NFR omits the JSON read.
11. **Nit.** The record schema omits fields.
12. **Nit.** Only the first matching active check warns.
13. **Nit.** The static-rule escapes are ambiguous, and `)?` bans optional groups.
14. **Nit.** Id collisions can happen after proposal time.
15. **Nit.** `recordStat` arguments are elided.

VERDICT: NO-GO. BLOCKERS: 1.

## Resolution

Each finding is resolved in draft 2. A fresh comprehension reviewer re-reads draft 2 (see the round 2 report below, once it is added).
