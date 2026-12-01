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

---

# Comprehension review, round 2 (draft 2, sha256 15851bed28a0be6ef32c97a825f9daaf0d3b4cc60b8ae238c5bc16da1de5862c, reviewer run aaf8472d122692398)

The reviewer returned VERDICT: GO with BLOCKERS: 0. They could paraphrase every section. Their Majors, condensed, with how draft 3 resolves each:

1. The goal "store overrides refused" contradicted support for `THUMBGATE_FEEDBACK_DIR`. *Resolved:* the goal now names the refused corpus overrides and says `THUMBGATE_FEEDBACK_DIR` is supported but not protected.
2. It was unclear which store the CLI writes, and how far a store's checks reach. *Resolved:* the CLI and the hook use the same store, and a store-scope table was added.
3. The hook's re-validation ran unbudgeted sample regexes. *Resolved:* the hook only runs `isValidRecord`, which does no sample matching. Patterns are built from words, so there is no ReDoS.
4. A budget-shortened timeout could reject an innocent check. *Resolved:* there are no timeouts anymore. Patterns built from words don't need them.
5. The audit log was undefined. *Resolved:* there are no audit rows anymore. Transitions go to an events file, defined in the doc.
6. The lifecycle was implicit. *Resolved:* a status-lifecycle table was added.

Nits 7–12 were resolved: the noise rate is unrounded, terms were glossed, the catch concept was removed, the store directories covered by protection are listed, ask and allow are spelled out, and "the person" and auto mode are defined.
