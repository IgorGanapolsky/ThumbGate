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

## Earlier pass (draft 4, doc_sha256 6360fbd94408ae8730cc331b66892f8dafce386abe9335442e43cae6e1111b2e, reviewer_run subagent:a89472c06032a5781): GO, 0 Blockers

Confirmed every round 1 and round 2 adversarial Blocker and Major resolved or recorded. Majors raised and how they were
handled in draft 5:

- M1 the 9 s deadline did not count the parent's Node start. *Resolved:* `startedAt` is the process start.
- M2 the native self-test could freeze updates where install scripts are refused. *Resolved:* refused only on a
  regression against the runtime being replaced; trade-off recorded.
- M3 no tests for the wired hook, `self-test-cursor` or the rebuild. *Resolved:* all three tested.
- M4 "the floor loads no native module" untested. *Resolved:* `THUMBGATE_CURSOR_GATE_TEST_BREAK_NATIVE` test.
- Nits: knowledge-conflict deny, approve-once and double audit records, Windows grandchildren, 4-hour check cadence,
  `nativeSelfTest` resolving from parent folders, plan checkpoints: all added to the doc or fixed in code.

## Final pass (draft 5): GO, 0 Blockers

The Files list and plan match the working tree. Previous Majors M1-M4 confirmed resolved; adversarial round 3
findings confirmed handled (canonical second pass implemented and tested, structural evaluators recorded, affected
files computed once, fsmonitor test present).

Majors:

- **M1. The self-heal-skip test passed whether or not self-heal ran** (no `hooks.json` to repair in the temp home).
  *Resolved in the tests:* a new test seeds `~/.cursor/hooks.json` with only the shell gate entry, asserts a fallback
  leaves it byte-identical, and a healthy run (control) changes it.
- **M2. `preToolUse` did not pass `startedAt`.** *Resolved in code:* `bin/cli.js` `cursor-pretool` passes the process
  start and `runCursorPreToolGate` forwards it, which is what the doc already states.

Nits:

- Tests use the repository checkout as a git repo: true in CI and local clones; accepted.
- fsmonitor test has no negative control: accepted (the test asserts the answer arrives in time and not as
  floor-unavailable).
- No unit test for the `startedAt` arithmetic: accepted; covered indirectly by the floor-unavailable timing test.
- Stale `TOTAL_DEADLINE_MS` comment: fixed. "about 8.5 s" vs 9 s and "daily check" in Rollout: wording nits, left.
- Files list understates the runtime test changes: the list names the file; accepted.
- Changeset overstated the native refusal: fixed ("stop loading compared with the current one").

VERDICT: GO
