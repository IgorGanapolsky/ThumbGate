---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-11-standards-presets.md
doc_sha256: 397c52bd8784190a216c23ae834ee5491ec14034c6610b7d449a4d513b7de83f
reviewer_run: a333d141aa66165e7
verdict: GO
blockers: 0
---

# Implementation-readiness review, round 2 (revision 3, final text)

History: a first readiness run (agent a69f94e5fb8aa504a) read revision 2 and returned GO with 0 Blockers and 8 Majors (patterns and gate fields not written down, crosswalk contents left to the implementer, NIST ids not listed, no schema field for the shadowing sample, no phasing, conditional file edits, under-specified CLI, no mechanism for "not flagged by the built-in set alone"). Revision 3 added the "Implementation decisions" section to answer them, and this fresh run read that final text. The reviewer had no shell, so its regex checks were by reading; the author ran the same four patterns through `thumbgate gate-check` earlier (fires and safe lookalikes as the doc lists).

## Earlier adversarial report

All 7 Majors confirmed resolved in the doc (LLM06 and LLM10 moved to not-covered, shadowing stated with `expectGate`, self-protection claim removed with an abuse analysis, bounded scans and timing test, rule-pack alternative added, file-damage cases specified, sources and numbering risk recorded). The reviewer also confirmed the four regexes are valid JavaScript RegExp sources, that the engine compiles them case-sensitively, and that it found no super-linear backtracking.

## Findings and how they are handled (design text is final; these become implementation constraints asserted by tests)

### Blocker
None.

### Major
- M1. `toolNames` unspecified for `std-*` gates, so they would apply to Edit and Write content. Handling: every library gate sets `"toolNames": ["Bash"]`; a test asserts an Edit and a Write carrying `sudo x` do not fire.
- M2. Which fields `preset` copies. Handling: the library entry is copied minus `safe`, plus `source` and `standards`; `--status` and idempotence compare `id`, `pattern`, `action` and `toolNames`.
- M3. Hosted or tenant detection left conditional. Handling: use `require('./feedback-scope').tenantDataScope()`; no fallback branch.
- M4. Section 2 says every pattern carries the 600-character bound; only the install pattern does, and its table row omits `python -m pip` and `sudo`. Handling: the three anchored short patterns are tested for timing as the bound's substitute; the table row is corrected in the code comments and `thumbgate standards` output, and the doc text is read as "bounded or anchored".
- M5. NIST ids and titles not listed in the doc; "grouped" ambiguous. Handling: the 19 ids and paraphrased titles are written in the crosswalk file from the AIRC core; "grouped" means a shared note, with GOVERN 6, MANAGE 2 and MANAGE 3 as three separate controls (3 partial, 16 not-covered).
- M6. Exact proof commands for built-in gates left to the implementer. Handling: discovery, caught by the proof test.

### Nit (all adopted in implementation)
`safe` commands assert only that this gate's id is absent; unknown framework exit code is 2 for `preset` and 1 for `standards`, both documented in help; `--status` lists the framework's gates only; `preset-gates.json` is `{ "gates": [...] }`; proof runs copy the `spawnSync` helper from `tests/rule-packs.test.js`.

VERDICT: GO
Blockers: 0
