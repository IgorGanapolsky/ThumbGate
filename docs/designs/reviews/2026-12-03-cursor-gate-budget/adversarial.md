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

Rounds 1 to 3 said NO-GO; each Blocker was fixed in the next draft and re-audited by a new subagent. Round 4, on the
final text, said GO.

## Round 1 (draft 1, doc_sha256 f0fbc611fb9d46febe59de18c269a830edcdc952da3f6f1d4785d9155785418e, reviewer_run subagent:a62da96314fe59797): NO-GO, 2 Blockers

- **B1. The floor was only the catastrophic declarative list**, missing the unconditional hard floor (secrets, canary,
  money, self-protect, holds), `DEFAULT_HARD_BLOCK_GATE_IDS`, `protected-branch-push`, earned blocks, and admin-override
  gates such as `outbound-email-send`. *Resolved (draft 3):* `evaluateBlockingFloor` runs the hard floor, then every
  block gate that is catastrophic or `gateBlocks(id)`; admin-override gates deny; strict mode denies.
- **B2. An agent can force the fallback** (slow `core.fsmonitor`, broken native binary) with no audit. *Resolved
  (drafts 3-4):* full floor, every fallback audited, fsmonitor off in the floor, a floor that cannot answer denies.
- Majors: unproven cause (both hypotheses now in Problem); floor config and deadline (same config loading, own child
  and deadline); swap window failing open (only bare package names count as missing infrastructure); SIGKILL orphans
  and state writes (process group kill; non-atomic writes under Risks); classification from free text (codes only);
  self-tests vs production (Risks, measured); missing Risks and alternatives (added). Nits: per-hook cost, test hooks
  keyed on `NODE_TEST_CONTEXT`, direct script keeps exit 0, approve-once loss and rollout metric recorded.

## Round 2 (draft 3, doc_sha256 8f76aff256a37052e5d93aca8a4edfbae094512e122d1e812b5ee49ac76ce39e, reviewer_run subagent:ac320f8d08b0843c7): NO-GO, 1 Blocker

- **The same git hang stalls the floor** (`extractAffectedFiles` runs git with fsmonitor), after which draft 3 allowed
  all but a few regex patterns, unaudited. *Resolved (draft 4):* floor child sets `core.fsmonitor=false`,
  `core.untrackedCache=false`, `GIT_OPTIONAL_LOCKS=0`; a floor that cannot answer denies, audited as
  `cursor-gate-fallback-floor-unavailable`; regex patterns removed; tested.
- Majors: clamp margin (6500, floor `min(2000, 9000 - elapsed)`, no self-heal on fallback); model download in the
  self-test (Risks, 0.47 s measured); missing tests (added); per-session limit (moot once the floor denies).

## Round 3 (draft 4, doc_sha256 6360fbd94408ae8730cc331b66892f8dafce386abe9335442e43cae6e1111b2e, reviewer_run subagent:a15e11b3dad5bcd14): NO-GO, 1 Blocker

- **The floor skipped the canonical second pass**, so `/usr/bin/git push origin main`, `"git" push origin main` and
  `sudo git push origin main` escaped `protected-branch-push`. *Resolved (draft 5):* the floor re-runs on
  `canonicalRetryInput` like `evaluateGatesAsync`; tested for all three.
- Majors: structural opt-in evaluators (recorded as a trade-off, none is a default block); affected files per gate
  (once per pass); process start not counted (`startedAt` from `process.uptime()`); native self-test freezing
  updates (regression-only rule); missing tests (fsmonitor repo, `bin/cli.js` exit codes and self-heal skip). Nits
  fixed: in-install module resolution, `GIT_CONFIG_PARAMETERS` dropped, stale test name.

## Round 4 (draft 5, final text, doc_sha256 5fed98c4fdfdc55b85f606801c8d1202890d8eef579fcff8f745b12923273f85, reviewer_run subagent:a8391426d2a2fbd0d): GO, 0 Blockers

All earlier Blockers confirmed resolved in code; no reachable bypass of a default block; fallback markers cannot be
forged and never reach Cursor; the original outage does not return on a healthy install.

- M1 a start-up over about 3 s left the floor no time. *Resolved:* the full check's budget is capped at
  `9000 - elapsed - 1500`, reserving the floor's share.
- M2 the floor skipped `gateAppliesToProject` and `gateForIntentMatch`. *Resolved:* both applied as in a full run.
- M3 strict-mode fallback denies were not audited. *Resolved:* `cursor-gate-fallback-strict`.
- M4 no test of a swap when native modules never built anywhere. *Accepted:* the rule is tested both ways; the Mac
  end-to-end check after release covers a real swap.
- Nits: fsmonitor test control and per-module regression comparison accepted as follow-ups; wording nits left;
  self-test `THUMBGATE_STATE_DIR` set to the temp home.

VERDICT: GO
