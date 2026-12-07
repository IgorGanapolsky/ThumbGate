---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-07-freehand-pre-bash-gate.md
doc_sha256: 48ddf9484fa1fcd94dd5368deb46bbc417688a4f8c97564dea845e84610af553
reviewer_run: a12e73843d65eda52
verdict: GO
blockers: 0
---

Reviewed text: draft 1 (committed as 48ddf94, hash above). The reviewer read only the doc and its persona file. No
Blocker; the reviewer said "No section was impossible to paraphrase". Its findings, in its own ranking, and how draft 3
resolves each:

**Majors**

1. "Block" vs "deny" undefined, and the fail-closed advice ("Retry ... npx thumbgate doctor") unclear about who it is for.
   Resolved: the glossary says deny and block mean the same; the message now tells the model to stop and tell the person,
   who runs `doctor` in a terminal (Plan step 6).
2. Self-protect definition hard to parse, and Goal 3 overstated against `cd ~/.freehand && rm config.json`, `$HOME/.freehand`,
   globs. Resolved: Goal 3 is "best-effort"; the matcher was rewritten (segments, `cd` tracking, wrappers, nested shells),
   anchored paths are listed, and the limits paragraph names what still gets through.
3. "Same idea Pax uses" for the mutation regex was unclear. Resolved: the Pax code is not reused; the doc lists the verbs and
   forms itself, and a regression list lives in `tests/freehand-hook-gate.test.js`.
4. Warnings are silent in Freehand and thumbs-down rules may be overestimated. Resolved: the Problem section states what
   a Freehand user really gets (refusals only; holds only if given through another ThumbGate-wired agent).
5. Vague rollback ("uninstall equivalents"). Resolved: rollback is "delete the one entry in an editor".
6. Undefined project terms (hold, canonical command, `hookAgent`, ship gate, ceilings, brief). Resolved: all defined in the glossary.
7. Experience of a 60 s timeout and a failing `npx`. Resolved: Alternatives and Accepted trade-offs state the cost (every bash
   command refused until fixed) and the recovery.

**Nits** (8 to 12): facts come from one version and no real binary runs in CI (moved to Accepted trade-offs); `event`
absent versus present (step 3 says every non-observational payload is gated); wording drift; "pax"-style names;
vague test commands (step 8 lists exact commands); the isolation mechanism of the tests (step 5 names the variables).

Misreadings the reviewer predicted (editing protection, thumbs-down blocking, deny versus block, `init` replacing hooks) are
each addressed in the Problem, Plan and `init` text of draft 3. One item it raised, that a lookalike string in an unrelated
hook could suppress installation, is handled by requiring the entry to mention both `thumbgate` and `freehand-gate`.

Verdict: GO
