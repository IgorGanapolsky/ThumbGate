---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-01-warm-gate-daemon.md
doc_sha256: a0bc842fa1c3d0968ccc048bcbc44d757cb4e4ffef30f694d0047f99c5771d90
reviewer_run: subagent:aad24cf9784d209ee
verdict: GO
blockers: 0
---

# Implementation-readiness review (Goldfish)

Persona `vendor/elephant-goldfish-model/agents/implementation_readiness.md`, standard `resources/document_standards/implementation-readiness-standard.md`. A new subagent of type `egm-implementation-readiness`, given the final text (revision 3, doc_sha256 a0bc842f…), the adversarial report and the linked code, scoped to part 1 (see the doc's "Delivery in two parts"), and told to disregard injected project instructions.

## Round 1: GO (0 Blockers, 0 Majors, 6 Nits)

Reviewer's summary: part 1 is ready to merge. Part 2's deferral is recorded clearly enough to implement later, and the stamp check in `scripts/design-review-gate.js` forces a fresh review before part 2 can merge.

Adversarial findings: round 1's M2 fix is in part 1 and was confirmed in code (`clearLocalProjectCache` exported from `scripts/project-identity.js` and called before every warm request in `scripts/gate-check-warm.js`); every other round 1 fix is daemon code that part 1 does not contain. Round 2 Majors 1 to 5 and Nits 1 to 6 are each recorded under "Accepted trade-offs / Open for part 2" with a planned fix and a rule that part 2 may not merge until each is fixed or re-reviewed. Confirmed in code: none of the new scripts is in `package.json` `files`, and the only change to a shipped file is one export; `bin/cli.js` still evaluates through `evaluateGateCheck` with no daemon fast path.

Checked against the standard: explicit file boundary; part 1 leaves the tree buildable and testable (`test:gate-verdict-diff` in `npm test`); the corpus has 39 tool calls and 3 file operations; 5 tests; both deny and non-deny verdicts asserted; fingerprints hold no text; both path spellings normalized; the bench fails on a child error or a wrong warm sample count; gates-engine loads lazily inside `evaluateGateCheck`, so its load-time state directory is the sandbox's.

Limitation the reviewer stated: it had no shell, so it did not run the tests or the harness. The Elephant ran them after the review: `node --test tests/gate-verdict-diff.test.js` 5/5 pass; `node scripts/gate-verdict-diff.js` 39/39 identical, 0 decision mismatches; `git diff origin/main -- bin/cli.js` empty.

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Nit | Plan steps 3 and 4 mix part 1 and part 2 work (package `files`, caps, daemon changeset). | Accepted: the "Delivery in two parts" section and the part 1 file list are authoritative; the doc text is left as reviewed so this GO stays bound to it. Part 2's revision labels each step. |
| 2 | Nit | Bench, harness and kill-switch sections describe part 2 behaviour in the present tense. | Accepted, same reason; part 2's revision fixes it. |
| 3 | Nit | `--against` validated only after the cold replay. | Fixed in code: `runDiff` checks it first. |
| 4 | Nit | Warm worker and bench child start with the developer's real env, so leftover callbacks could run with the real HOME. | Fixed in code: both start with the sandbox env and the sandbox project as cwd. |
| 5 | Nit | `project-identity.js` comment names the daemon, not in the tree. | Fixed in code: names `scripts/gate-check-warm.js`. |
| 6 | Nit | Round 2 Major 2's planned fix leaves a choice open. | Accepted for part 2, which must pick one and pass a fresh round. |
