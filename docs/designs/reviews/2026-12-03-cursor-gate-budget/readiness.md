---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-03-cursor-gate-budget.md
doc_sha256: 5fed98c4fdfdc55b85f606801c8d1202890d8eef579fcff8f745b12923273f85
reviewer_run: subagent:a8116cd8811019e3a
verdict: GO
blockers: 0
---

# Readiness review (Goldfish), final pass on draft 5

Earlier pass on draft 4 (doc_sha256 6360fbd94408ae8730cc331b66892f8dafce386abe9335442e43cae6e1111b2e, reviewer_run
subagent:a89472c06032a5781): GO, 0 Blockers. Its Majors, all resolved in draft 5: the 9 s deadline now counts process
start; the native self-test refuses only regressions; tests added for the wired `bin/cli.js cursor-gate` hook,
`self-test-cursor` and the rebuild call; a test breaks every native addon and the floor still answers. Its Nits
(knowledge-conflict deny, approve-once, Windows grandchildren, 4-hour cadence, in-install resolution, checkpoints) were
added to the doc or fixed.

Final pass (draft 5): GO, 0 Blockers. Files list and plan match the working tree; adversarial round 3 findings handled.

- **M1. The self-heal-skip test passed whether or not self-heal ran.** *Resolved:* a new test seeds
  `~/.cursor/hooks.json`; a fallback leaves it byte-identical and a healthy run (control) changes it.
- **M2. `preToolUse` did not pass `startedAt`.** *Resolved:* `cursor-pretool` passes the process start and
  `runCursorPreToolGate` forwards it, as the doc states.
- Nits: tests use the checkout as a git repo (true in CI); no fsmonitor control or `startedAt` unit test (accepted);
  stale `TOTAL_DEADLINE_MS` comment and changeset wording fixed; other wording nits left.

VERDICT: GO
