---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-07-command-family-matching.md
doc_sha256: 0f8f4b2cbf66b77e825c7f6d6194bd337f6ac41ca546a066b2190628949c9428
reviewer_run: subagent:cde80b94e8c8
verdict: GO
blockers: 0
---

Reviewer report, copied as delivered (fresh subagent, no project context):

**What this proposes**
ThumbGate is a pre-action checker for AI coding agents. A PreToolUse hook compares each tool call, such as a shell command, against "gates" (rules with a pattern and a warn or block action). Today a gate learned from a thumbs-down matches only the literal command text, so rewordings slip through (2 of 20 caught). The design adds `scripts/command-family.js`. It normalizes a command into program plus tokens: wrappers are stripped, aliases and package runners are unified, and noise flags are dropped. It stores that token set as a new `command-family` intent on the learned gate. A later command matches if one of its shell segments has the same program, contains all the learned tokens in any order, and has no dry-run or help style flag. A family match only warns by default. It refuses only when `THUMBGATE_THUMBS_DOWN_BLOCKS=1` is set and the gate is `hardDeny`. The target is at least 16 of 20 rewordings flagged with no new false alarms.

**Findings**

1. **Major.** Goals vs. results (lines 11, 47). The goal is "at least 16 of 20 rewordings flagged, where the headline number counts only the learned rule". The expected result is 14 of 20 learned, and the doc admits this misses the goal. A cold reader cannot tell whether the goal was met or the goal was redefined.
2. **Major.** "Shipped check" is undefined (lines 45, 47). The doc also does not say whether those 2 are counted in the 2 of 20 baseline.
3. **Major.** Intent selection order is unclear (line 37). A gate holds one intent, so a reader cannot tell what happens to a command that qualifies for both. `learnedFamily` can also return nothing for a compound command; the doc does not say whether `intentFor` then falls through to `command-words`.
4. **Major.** "Effect rules" are confusing (lines 29, 47). It does not say which side gets the extra family. The `gh release delete v1.2.0` example is hard to follow.
5. **Major.** Tokenization rules are partly ambiguous (lines 24-27): the `cd` absorption rule, "Aliases per exact spelling", "Bundle expansion only for rm, git, cp, mv", and the `-e` alias when `-e` means something else for another program.
6. **Major.** The comparison condition (2) has an unstated case (line 33): whether the learned command's own wrappers, noise flags and dry-run flags are normalized the same way before comparison, and how the "same program" check works after wrapper removal, for example for `npx`.
7. **Major.** The measurement is hard to verify (lines 7, 45-47). The "3 control commands" are never described, the false-alarm counts mix the controls (0) with 3 of 20 near misses, and "Expected after, from a run on this branch" gives no reproduction reference.
8. **Nit.** Undefined project terms: Law 12 has a circular lead-in, `thumbgate unblock` is never explained, "capture" and "the default install" are not defined, `familyOf` appears without being introduced.
9. **Nit.** Section naming and flow: "Accepted trade-offs" and the end of Measurement repeat the same 4 misses; "Terms" sits after use of "gate" and "intent".
10. **Nit.** "Outside reviews of thumbgate.ai in Dec 2026" has no link; the wrong earlier "0 of 20" figure is mentioned but not located.

VERDICT: GO

## Resolution

Majors 1 to 7 were fixed in the doc after this round: the Goals paragraph now says the 16 target is met only on the broader count and the headline is learned-only 14 of 20; "shipped check" is defined and kept out of the baseline; Where it plugs in states that a gate holds one intent and gives the fall-through order; effect rules are described as candidate-side; aliases are per program with the bundle programs named and `-e` never aliased; the Measurement section separates controls from near misses and names the benchmark command. Nits 8 to 10 are accepted.
