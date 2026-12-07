---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-07-command-family-matching.md
doc_sha256: a765d75d8c1e7044225f2527c1bc38c591c4e56a3c1ebc10651603d5e9965caf
reviewer_run: subagent:1a66effbbafc
verdict: GO
blockers: 0
---

Reviewer report, copied as delivered (fresh subagent, no project context):

Implementation readiness review of the final text. I read scripts/command-family.js, the intent code in scripts/rule-mutation.js, gateForIntentMatch, docs/benchmarks/repeat-mistake.md, the list of test names, and the grep results for package.json and the changeset. I had no shell, so none of the benchmark figures is reproduced by me.

**Blocker**
- None found.

**Major**
1. The "ready to implement" bar is not met (Zero-Decision Rule). The doc describes behaviour and file purposes, but several choices stay with the implementer: the `TOKENIZER_VERSION` value, the exact noise-flag list, the alias, wrapper and package-verb tables, the regexes for effect rules and redirections, the `MIN_TOKENS` value and the bundle limit. The Files list is path-level only, with no function signatures or phase order. The doc is mostly a retrospective description of code that already exists.
2. The doc and the code disagree on the noise flags. The code also drops `--no-progress` and `--color`, and treats `--no-op` as harmless; the doc lists neither.
3. The test plan has no named cases for the gate-level behaviour. No test pins the change in gates-engine.js (hardDeny gate + THUMBGATE_THUMBS_DOWN_BLOCKS=1 + `command-family` intent returns the gate unchanged). No test for the version guard.
4. The learned-side effect-rule trade-off is only partly specified. A learned `git push origin :branch` or `gh api -X DELETE .../releases/123` is not specified.

**Nit**
- Design line 27 ends with a doubled period.
- The design doc says "4 true misses" and the benchmark doc says "6 misses"; consistent, but state the difference once.
- `intentFor` falls through to `command-words` also for a single-token command or a program in ORDERED_PROGRAMS; the doc states it only for compound commands.
- The doc should record the commit or run command used for the expected numbers.
- Verify that `tests/command-family.test.js` is in the test script.

**Does the implementation match the doc?** Mostly yes, from reading alone: intentFor and intentMatches match the doc, including the `v` guard; the gates-engine.js change matches; the tokenizer, learnedFamily and familyCovers match. Deviations are the noise-flag and harmless-flag additions in Major 2.

VERDICT: GO

## Resolution

Major 1: accepted; the tables live in `scripts/command-family.js`, which the Files section names, and the code was built before the review. Major 2: fixed, the code's noise and harmless lists now equal the doc's. Major 3: fixed, `tests/command-family.test.js` now pins `gateForIntentMatch` (warn by default; refuse only for a hardDeny gate with a command-family intent when THUMBGATE_THUMBS_DOWN_BLOCKS=1) and the tokenizer-version guard; `gateForIntentMatch` is exported for it. Major 4: accepted; the learned side stores its own tokens, recorded as a limit. The package.json test-list entry is present in `test:feedback-reward`. Nits accepted.
