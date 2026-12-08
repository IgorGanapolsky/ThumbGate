---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-07-field-report-regression-suite.md
doc_sha256: e9cbd1cd7e78b372ae4186c788bf7cb1e6c2a61cc284faf6dd4536da4b60dd41
reviewer_run: subagent:4fe681658ea0
verdict: GO
blockers: 0
---

Reviewer report, copied as delivered (fresh subagent, no project context; it read the doc at the revision hashed above):

## What this proposes
The doc proposes fixing four bugs reported from a Claude Code session on Igor's Mac, and adding a replay test suite that gates npm publishing. (1) Thumbs-down "hold" warnings falsely say the call is blocked, so the agent stops. The fix is a separate advisory text saying "this is advice, not a block", used when the gate only warns. (2) The probe-storm detector counts ThumbGate's own advisories and read-only calls, so it fires falsely. The fix is to ignore reads and own advisories. (3) Lessons get attached to unrelated read commands, and `curl` of an internal health URL with a header is wrongly flagged as egress. The fix is no lessons on reads, plus a looser `isPlainHttpRead`. (4) A contradicting human thumb gets marked pruned and disappears. The fix is to prune only when `reviewOrigin` is `automated` or `imported`. A fixture-driven test replays whole sessions through the real hooks, asserts three invariants, and runs in `npm test` and in the publish workflow before `npm pack`.

## How the existing system works, per this document
A PreToolUse hook (`bin/cli.js gate-check`) checks each tool call against gates. Since Dec 1 almost all gates only warn, and only the ids in `DEFAULT_HARD_BLOCK_GATE_IDS` block. `send-gate.js` words every thumbs-down hold as a refusal. `gates-engine.js` `warnOnlyResult` turns the refusal into a warning but keeps the refusal wording. `probe-storm-gate.js` counts distinct calls that tripped any gate in 10 minutes and says "stop" at 8. `feedback-loop.js` uses Bayesian `shouldPrune` to mark contradicting feedback as pruned, and pruned records are skipped by the lesson DB and by hosted sync.

## Unclear points
- The doc says the suite checks "three invariants" (Problem, Goals), but section 5 lists only two numbered ones, (1) and (2). The third is never named. It may be the pruning behavior, which is described only as "separately".
- Section 2 refers to a "refused" read and a "refusal" (deny, ask or block). The doc doesn't say how `observe` learns this, or what "output" means here. The doc also doesn't say what "tripped a gate" means for a warn-only gate.
- "Context patterns" and "context" in section 5 are not defined. It is unclear whether context means the hook's output text or something else.
- `reviewOrigin` values are listed (`human`, `unverified`, `automated`, `imported`), but it is not said who sets them or where.

## Findings

### Blocker
None.

### Major
1. **Third invariant missing.** The Problem and Goals say "three invariants", but section 5 states only two. The third is never named, so a reader can't verify the suite covers what was promised.
2. **"Fail on base commit" is not defined.** Step 6 says to confirm each case fails on the base commit. It doesn't say how to do that (checkout, stash, or a named base). The doc doesn't say how the suite proves it catches the past regressions it was built for. A reader can't reproduce this.
3. **Unclear "Dec 1 hard-block cut" and "1.83.3" history.** The Problem cites these as prior fixes that re-broke. It doesn't say what they were or why they regressed, so the root-cause claim ("nothing replays a whole session") is asserted, not shown.
4. **Pruning side effects are not stated.** Section 4 keeps human feedback un-pruned and adds `contradictionFlag` and `keptReason`. It doesn't say whether downstream consumers (lesson DB, hosted sync) now ingest the contradicting records. The doc also doesn't say what a person sees, nor whether contradictory lessons can now produce conflicting rules. The visible effect, which is the stated rationale, is never described.
5. **Egress loosening is a security-relevant change that is only asserted safe.** Allowing `Accept:` and `User-Agent:` headers and up to three leading path segments is claimed safe because other headers still disqualify. "Plain value" is not defined, so a reader can't tell whether a value containing `$(...)` or a backtick is rejected. The Risks section doesn't cover this change.
6. **Own-advisory matching by id prefix.** The prefixes are `auto-`, `learned-`, `lesson`, `thumbs-down`, `repeat-after-deny`, `send-`. The Risks section says the ids are "listed in the module and tested", but nothing in the plan adds that test. The suite description doesn't include it either.

### Nit
1. Undefined project terms: "ECI", "Igor" (no role given), "`/ship`", "changeset", "`warnOnlyResult`" (explained only partly), "strict mode", "guard-killing". "Design-Doc:" is also unexplained to an outsider.
2. "`hook-auto-capture`" is named as a real command in section 5 but never described.
3. The Detailed Implementation Plan mentions `isOwnAdvisory` and `isRefusal` helpers that the Plan section doesn't introduce. Only `isOwnAdvisory` is exported.
4. The `/ready` or `/live` "suffix" wording is ambiguous: it is unclear whether these are also allowed with leading segments.
5. The Problem quotes "15 different calls tripped guards" and 8 as the threshold. It doesn't say whether the threshold is unchanged.
6. The "Run release safety checks" step is named without saying that it already exists.

**Verdict: GO**

## Author's resolution notes
Majors 1, 4, 5 and 6 were fixed in the doc (three numbered invariants, prune and egress detail, an Accepted trade-offs section, tests that pin the prefix list). Major 2: the author ran the new suite against the base scripts and 4 of the new tests failed there. Major 3 is context the doc cites and is accepted as written. The nits on project terms were left as is.
