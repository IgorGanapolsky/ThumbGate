---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-03-cursor-gate-budget.md
doc_sha256: 5fed98c4fdfdc55b85f606801c8d1202890d8eef579fcff8f745b12923273f85
reviewer_run: subagent:a8391426d2a2fbd0d
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic), four rounds

Rounds 1 to 3 said NO-GO; each Blocker was fixed in the next draft and re-audited by a new subagent. Round 4, on the final text, said GO.

## Round 1 (draft 1, doc_sha256 f0fbc611fb9d46febe59de18c269a830edcdc952da3f6f1d4785d9155785418e, reviewer_run subagent:a62da96314fe59797): NO-GO, 2 Blockers

Blockers:

- **B1. The floor was only the catastrophic declarative list.** The engine first runs `evaluateUnconditionalHardFloor`
  (secret guard, canary, security scan, financial floor, self-protect, send-gate holds) and `DEFAULT_HARD_BLOCK_GATE_IDS`
  / `protected-branch-push` / earned blocks also refuse; none were in the floor, and `outbound-email-send` was skipped
  because it needs an admin override. *Resolved (draft 3):* `evaluateBlockingFloor` runs the unconditional hard floor,
  then every block gate in the catastrophic set or for which `gateBlocks(id)` is true, admin-override gates deny, and
  strict mode denies.
- **B2. An agent can force the fallback** (a slow `core.fsmonitor` so engine git calls hang; breaking a native
  binary), turning B1 into a bypass, with no audit. *Resolved (drafts 3 and 4):* with the full floor a forced fallback
  drops only what is warn-only by default; every fallback is audited; the floor runs with fsmonitor off and a floor
  that cannot answer denies. A circuit breaker was rejected (reason under Alternatives).

Majors and how they were handled:

- M1 unproven root cause, and an unbuilt module throws fast rather than timing out; a model download on a slow first
  run fits better. *Resolved:* Problem now gives both hypotheses and says the design holds for either; the first-run
  download is a Risk with a follow-up.
- M2 floor config differs from a full run and has no deadline. *Resolved:* the floor uses `selectHarness` plus
  `loadGatesConfig` like a full run, runs in its own child with a deadline.
- M3 swap window fails open on `MODULE_NOT_FOUND`. *Resolved:* only a bare third-party package name counts as missing
  infrastructure; a missing ThumbGate file, or a child with no answer, fails closed.
- M4 SIGKILL can corrupt state and orphan grandchildren. *Resolved in part:* the child is detached and its whole process
  group is killed. Non-atomic state writes are recorded under Risks (Cursor already kills hooks at 10 s today).
- M5 classification too broad and controllable from input. *Resolved:* error codes only, plus a message that must
  start with the bindings text; no stderr regex; network codes dropped. Tested with a `SyntaxError` quoting the text.
- M6 self-tests do not exercise production. *Recorded under Risks:* measured run in an empty home, Node is the shim's.
- M7 missing Risks section and alternatives. *Resolved:* Risks and mitigations added; warm daemon, fail-closed with
  rebuild, worker thread and circuit breaker added to Alternatives.

Nits: N1 cost per hook now counted for both hooks; N2 test hooks keyed on `NODE_TEST_CONTEXT`, not `NODE_ENV`; N3 the
direct-script entry keeps exit 0; N4 approve-once loss recorded under Risks; N5 Rollout now has a success measure
(fallback audit records) and a rollback trigger.

## Round 2 (draft 3, doc_sha256 8f76aff256a37052e5d93aca8a4edfbae094512e122d1e812b5ee49ac76ce39e, reviewer_run subagent:ac320f8d08b0843c7): NO-GO, 1 Blocker

B1 confirmed resolved as long as the floor answers; the broken-binary vector covered (the floor loads no native module).

Blocker:

- **The same git hang stalls the floor.** `extractAffectedFiles` runs `git diff`/`ls-files` (which run
  `core.fsmonitor`) inside self-protect and every declarative match, so the floor times out and draft 3 then allowed
  everything but a few regex patterns, with no audit. *Resolved (draft 4):* the floor child runs with
  `core.fsmonitor=false`, `core.untrackedCache=false` and `GIT_OPTIONAL_LOCKS=0`; a floor that times out or cannot
  answer **denies**, audited from the parent as `cursor-gate-fallback-floor-unavailable`; the regex patterns are gone.
  Test: floor delayed 20 s, `echo ok` denied in under 7 s with the audit record.

Majors:

- M1 no margin at the top of the clamp. *Resolved:* clamp 6500, floor deadline `min(2000, 9000 - elapsed)`, self-heal
  skipped on fallbacks; worst case written out.
- M2 cursor self-test may depend on a model download. *Recorded under Risks* with the 0.47 s measurement; a refusal
  keeps the working runtime.
- M3 tests do not cover the deciding paths. *Resolved:* tests for floor-unavailable deny, protected-branch-push deny
  with audit, and the allow audit record. Earned and opted-in blocks go through the same `gateBlocks` call.
- M4 no per-session limit. *Moot:* a floor that cannot answer now denies, so repeated forced fallbacks gain nothing
  beyond what is warn-only by default.

Nits: strict check now uses the engine's rule; built-in pattern gaps moot (patterns removed); draft naming fixed;
affected files computed per gate recorded as a follow-up; audit records carry the hook name.

## Round 3 (draft 4, doc_sha256 6360fbd94408ae8730cc331b66892f8dafce386abe9335442e43cae6e1111b2e, reviewer_run subagent:a15e11b3dad5bcd14): NO-GO, 1 Blocker

Round 2's Blocker and the round 1 audit gap confirmed resolved; "the floor loads no native module" confirmed by
reading the engine's top-level requires.

Blocker:

- **The floor skipped the engine's canonical second pass**, so `/usr/bin/git push origin main`, `"git" push origin
  main` and `sudo git push origin main` escaped `protected-branch-push` during a fallback. *Resolved (draft 5):* the
  floor runs the declarative loop again on `canonicalRetryInput`, as `evaluateGatesAsync` does; tested for all three.

Majors:

- M1 structural opt-in evaluators are not in the floor. *Recorded:* listed under Blocking floor and Accepted
  trade-offs (none is a default block).
- M2 affected files recomputed per gate. *Resolved:* once per pass, with governance state and constraints.
- M3 elapsed time did not count process start. *Resolved:* `startedAt` is the process start.
- M4 the native self-test could freeze updates on npm 12. *Resolved:* refused only on a regression.
- M5 missing tests. *Resolved:* fsmonitor repository test, `bin/cli.js cursor-gate` exit codes and self-heal skip.

Nits: `nativeSelfTest` only trusts a module inside the install; `GIT_CONFIG_PARAMETERS` removed from the floor's
environment; stale test name renamed; a paired allow/deny record after a kill is accepted (both carry the hook).

## Round 4 (draft 5, final text, doc_sha256 5fed98c4fdfdc55b85f606801c8d1202890d8eef579fcff8f745b12923273f85, reviewer_run subagent:a8391426d2a2fbd0d): GO, 0 Blockers

All earlier Blockers confirmed resolved in the code; no reachable bypass of a default block found; the fallback
markers cannot be forged and never reach Cursor; the original outage does not return on a healthy install.

Majors and how they were handled (code only; the doc's text already describes the intended behaviour):

- M1 after a start-up slower than about 3 s, a timeout left the floor no time, so it denied. *Resolved:* the full
  check's budget is now also capped at `9000 - elapsed - 1500`, so the floor's share is reserved first.
- M2 the floor skipped `gateAppliesToProject` and `gateForIntentMatch`, which could deny where a full run warns.
  *Resolved:* both are applied before the blocking test, as in the full run.
- M3 strict-mode fallback denies were not audited. *Resolved:* audited as `cursor-gate-fallback-strict`.
- M4 no test shows an update swapping in when native modules never built anywhere. *Accepted:* the regression rule
  is tested in both directions; a full swap needs a real CLI and is covered by the Mac end-to-end check after release.

Nits: preToolUse `startedAt` (fixed before this round); fsmonitor test control (accepted); per-module regression
comparison (accepted, follow-up); doc wording on 8.5 s, the check cadence in Rollout and a numeric fallback threshold
(left as wording nits); self-test now sets `THUMBGATE_STATE_DIR` to the temp home (fixed).

VERDICT: GO
