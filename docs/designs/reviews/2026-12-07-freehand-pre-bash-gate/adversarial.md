---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-07-freehand-pre-bash-gate.md
doc_sha256: 606fa1576f4c9045769fa2a410873a2ef309d10c25e6c265528414c315341eae
reviewer_run: a3ec38961efb1851a
verdict: GO
blockers: 0
---

Two rounds, each by a new reviewer.

## Round 1 (run a451343866827bab5, draft 1, doc hash 48ddf9484fa1fcd94dd5368deb46bbc417688a4f8c97564dea845e84610af553): NO-GO, 3 Blockers

- B1 Goal 3 failed on ordinary commands and a corrupted config turns the gate off. Resolved in draft 2: best-effort wording, real `FREEHAND_HOME`
  and `cd` tracking, the config-loss limit stated.
- B2 Unknown `event` names failed open. Resolved: only the three observational events exit 0; others with a command are gated; none fails closed.
- B3 A hostile repository could shadow `npx`. Resolved with evidence: the canonical command uses the absolute runtime path and `npm exec
  --prefix`; checked that a `.npmrc` planted in the current folder is not read with `--prefix`.
- Majors M1 to M7 (unargued 60 s and fail-closed, config write race and symlinks, idempotency, false positives, overclaimed value,
  `session` key, process gaps) were addressed in draft 2: Alternatives, Accepted trade-offs, an in-adapter 40 s deadline, `session` mapped,
  narrower protected paths, a timeout upgrade path.

## Round 2 (run a3ec38961efb1851a, draft 2, doc hash 606fa1576f4c9045769fa2a410873a2ef309d10c25e6c265528414c315341eae): GO, 0 Blockers

Contract claims confirmed against `hooks.py` and `session.py`. Findings and draft 3's resolution: (Major 1) self-protect missed `&`, grouping,
wrappers, `bash -c`, `find -delete`, other redirects, `chmod 000`, `sponge`: the matcher now covers them, each is in a regression test, and
what remains (`cp -t`, `awk -i`, `ed`, `git -C`, globs, interpreters, symlinks) is named. (Major 2) false positives from an unanchored
`.freehand`, `dd if=`, a stale `cd`: anchored paths, `dd` by key, `cd` reset, tests. (Major 3) the model can lift a hold with `unblock`:
stated in the Problem section (never for secret, catastrophic or self-protect gates). (Major 4) config-parse claim overstated: corrected;
the `doctor` check is a named follow-up. Nits: `init` needs `timeout_s` 45 or more; reason cut to 950 characters; `chmod 444` rejected in
Alternatives; `null`/`false`/`0` configs refused.

Verdict: GO
