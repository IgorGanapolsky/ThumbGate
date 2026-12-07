---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-07-freehand-pre-bash-gate.md
doc_sha256: 5cd3528e3b3117bd67c5d2dd7b8f3a12d461cf96f1310066868d43cfef91f298
reviewer_run: abcaa607b11d8c4d2
verdict: GO
blockers: 0
---

Read the final text (draft 3) and the code and tests that implement it. The reviewer had no shell: it traced the code by
reading it and did not run tests. It verified the Freehand contract claims against `hooks.py` and confirmed that every
Blocker and Major in `adversarial.md` is resolved in the doc and the code, not only claimed (matcher forms, false
positives, event handling, hold wording, config-parse wording, the 950-character cut, the `null`/`false`/`0`/`[]` refusal,
the 45 s minimum timeout, the `chmod 444` alternative).

**Blocker:** none.

**Major**

1. Stamp and hash currency: `adversarial.md` carries the hash of draft 2, not the final text. Resolution: the adversarial
   reviews are not required to match the final hash (`finalDoc: false`); only readiness is, and this report carries the final
   hash. `node scripts/design-review-gate.js stamp` and `verify` are run on the final text.
2. The deadline and fail-closed-on-throw behaviour had no direct test. Resolution: a test now pins the 40 s default and the
   1 s to 55 s clamp of `THUMBGATE_FREEHAND_GATE_BUDGET_MS`. A hung or throwing engine is not injected; the fail-closed text is
   covered through bad input. Recorded as a known gap.
3. The command `init` writes was never executed. Resolution: a test now writes the config with `init`, takes the written
   `pre_bash` command, runs it through `sh -c` against a seeded runtime directory exactly as Freehand does, and expects exit 2
   for `rm -rf /` and 0 for `ls`.

**Nits (not changed in the doc, to keep this review current):** Plan step 6 and step 8 mention two ceiling tests while Files
lists three (the third is `tests/public-core-boundary.test.js`); the `init` matcher also accepts `freehand-hook-gate`; the
pure self-protect tests now pass an explicit environment instead of the ambient one; a positive control for the approve-once
code is not added; a dangling symlinked config falls back to replacing the link; the written file mode is subject to umask;
`adversarial.md` mixes two rounds (its front matter verdict covers round 2).

Verdict: GO
