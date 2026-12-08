# Repeat-refused-action escalation (loop guard)

Status: draft v2 for Goldfish review. Author: Claude (Elephant), 2026-12-08. Revision 2 replaces a "new deny gate" design after the first adversarial review showed a new deny cannot work (see Alternatives 1).

## Problem

An agent whose tool call ThumbGate refused often sends the identical call again, then again, burning tokens and the person's patience. The refusal itself already works: the same gate refuses every identical retry. What fails is the message. Each refusal looks the same as the last, so nothing tells the agent "you are in a loop, stop and ask".

Terms used here:
- **Refusal**: a hook output that denies a tool call, either `permissionDecision: "deny"` or the older `decision: "block"`. Only refusals that ThumbGate's own hook emits are visible to it. A Claude Code permission-rule denial or a person's own "no" in the permission prompt never reaches ThumbGate, so this guard cannot see those.
- **Attempt key**: the identity of "the same action" (defined in the Plan).
- **Gate**: a ThumbGate rule; its id appears as `[GATE:<id>]` in the refusal reason.
- **Person turn**: a user prompt, logged by the UserPromptSubmit hook in the project's feedback dir (the same log `repeat-after-deny` reads via `lastUserTurnAt` in `scripts/auto-promote-gates.js`).

Existing `repeat-after-deny` (learned gate, exists only after a person thumbs-downs "retried a denied action without my yes") denies the first retry and does nothing for a new user. This guard needs no prior feedback and refuses nothing new.

## Plan

**Add no new refusal.** The guard wraps the final hook output. When the output is a ThumbGate refusal, it counts consecutive refusals of the same attempt key and appends an escalation sentence to the existing refusal reason. The original decision, gate id and exit behavior are unchanged, so nothing that was allowed becomes blocked, no override or approval flow changes, and there is no verifier-tax risk from this guard (it can only change wording).

**Attempt key** (`attemptKey(toolName, toolInput)`):
- `Bash`: the command with comments and surrounding whitespace removed and runs of whitespace collapsed.
- `Edit`, `MultiEdit`, `Write`, `NotebookEdit`: tool name plus `file_path`.
- Any other tool: `callDigest` from `scripts/auto-promote-gates.js`.

**State** (`repeat-refused-loop-state.json` in the feedback dir, written to a temp file then renamed): entries `{ sessionId, key, count, gates[], at }` plus one per-session counter `{ sessionId, totalRefusals, at }`. Entries older than 24 hours are dropped. When more than 200 entries exist the least recently updated entry is evicted. No session id means no tracking (the guard is a no-op; some hosts send none).

**Counting.** After each hook run (`run` and `runAsync`, the only paths that emit hook output):
- Refusal for key K: `count` for K increases by 1, the refusing gate id is added to `gates[]` (a different gate for the same key does not reset it), and `totalRefusals` for the session increases by 1.
- Allowed output for key K: the entry for K is removed (the loop ended).
- A person turn newer than the entry's `at` resets that entry on the next read.
- Refusals that carry an approval path stay uncounted and unannotated, exactly like `rememberDeniedCall`: an admin-override deny with an "Approval request:" line, and a secret deny that issued an approve-once code.

**Escalation text.** With N from `THUMBGATE_REPEAT_LOOP_MAX` (integer, default 3, clamped to 2..20). `c` is the number of consecutive refusals of this key including the current one:

| c (N = 3) | What the agent sees |
| --- | --- |
| 1 | The original refusal, unchanged |
| 2 | Original refusal + "This exact call was refused 2 times (gates: X). Change the approach instead of retrying." |
| 3 and above | Original refusal + "STOP: refused c times in a row (gates: X). Do not send this call again. Try a different action, or tell the person what you need; their next message resets this counter." |

The second counter fires one message per 10 total refusals in a session even if every key differs (key cycling): "10 refused calls this session. You are being refused repeatedly; pause and ask the person."

**Controls.** `THUMBGATE_REPEAT_LOOP=off` disables it. It writes no gate stats of its own for allow/deny decisions; it records one `loop-escalated` stat per annotated refusal (gate id `repeat-refused-loop`, tool, key hash, count) and one `loop-ended` stat when an allowed call clears an entry. Because it blocks nothing, there is no `unblock` flow and it is not added to `DEFAULT_HARD_BLOCK_GATE_IDS`.

**Where it runs.** Two call sites in `scripts/gates-engine.js`, immediately beside the existing `rememberDeniedCall(rawInput, output)` calls in `run` and `runAsync`, before the first-block upsell wraps the output. `evaluateBlockingFloor` and `runHardFloor` are not touched (they never emit hook output), so no double counting.

**Measuring whether it works.** From the `loop-escalated` and `loop-ended` stats: (1) loops that reach 10 or more consecutive refusals per week, target near zero; (2) share of loops that end within 3 attempts after the STOP message, which says whether the wording changes behavior; (3) loops that end with a person turn instead (the agent stopped and asked). No false-positive metric is needed because nothing new is refused.

**Evasion.** Reworded shell commands start a new key, so one loop of K variants shows K separate messages; the per-session counter catches key cycling. A loop through a different tool (Edit refused, then `sed -i`) is not linked; that stays with the existing gates. These are accepted limits of a wording-only guard.

## Alternatives

1. **A new default deny gate that blocks after N identical refusals** (this document's first draft). Rejected after adversarial review: the same gate already refuses every identical retry, so a second deny adds nothing; it would run after the early-return floors so the key loops never reach it; adding its id to `DEFAULT_HARD_BLOCK_GATE_IDS` would make it impossible to unblock; and at count N it would pre-empt the original gate's own override and approve-once flows. Escalating the text is the part that adds value.
2. **Block on the first retry by default** (`repeat-after-deny`). Rejected as a default: it blocks legitimate single retries and drives workarounds.
3. **Count every repeated tool call, refused or not.** Rejected: polling and repeated test runs are legitimate.
4. **Ask a model whether the agent is looping.** Rejected: probabilistic and not auditable.
5. **Use `permissionDecision: "ask"` on repeats.** Not adopted: the official hooks page lists `ask` but does not say what it does in non-interactive runs, where nobody can answer.
6. **Halt the agent with a hook `continue: false` stop after N.** Possible follow-up once its semantics are verified; out of scope.
7. **Make `repeat-after-deny` default-on.** Rejected: it is coupled to learned-gate storage and thumbs-downs.

## Files

- `scripts/repeat-refused-loop.js` (new): `attemptKey`, state read/write, `annotateRefusal(rawInput, output)` returning the output (annotated or unchanged), stat helpers.
- `scripts/gates-engine.js`: call `annotateRefusal` beside both `rememberDeniedCall` calls (`run` and `runAsync`). No change to `evaluateUnconditionalHardFloor` or `DEFAULT_HARD_BLOCK_GATE_IDS`.
- `tests/repeat-refused-loop.test.js` (new).
- `tests/public-core-boundary.test.js` and `tests/public-bundle-ratchet.test.js`: raise the packaged-file ceilings by one for the new script.
- `.changeset/repeat-refused-loop.md` (new).

## Detailed Implementation Plan

1. `annotateRefusal(rawInput, output)`: parse `output` as JSON (a non-JSON or non-refusal output is returned unchanged). Read the refusal reason from `hookSpecificOutput.permissionDecisionReason` or the top-level `reason`. Take the call from `canonicalizeHookInput(rawInput)`: `session_id`, `tool_name`, `tool_input`, `cwd`. Resolve the feedback dir with `resolveFeedbackDir({ cwd })`. Skip when the session id is empty, when `THUMBGATE_REPEAT_LOOP=off`, or for the two approval-path refusals. Parse gates from every `[GATE:<id>]` in the reason, else `unknown`.
2. Update state under a read-merge-write with temp-file rename. A torn or unreadable file counts as empty and the next write replaces it (best effort, never throws). Parallel tool batches may lose a count; the effect is a message one step late, never a wrong block.
3. For an allowed output (no refusal), if an entry for the key exists, remove it and record `loop-ended`.
4. Escalation per the table; writing the new reason back into the same field and re-serializing with `JSON.stringify`. Any error returns the original output.
5. Tests: key normalization (whitespace and comments collapse, edit text ignored, path respected); the N=3 table from c=1 to c=4; a different gate on the same key keeps counting; an allowed call clears the entry; a person turn resets it; per-session counter fires once per 10; key cycling; approval-path refusals untouched; no session id is a no-op; `off` switch; corrupt state file; output of a refusal still has the original decision and gate id; `run` and `runAsync` both annotate; `repeat-after-deny` still denies first.

## Accepted trade-offs

- The guard changes words, not decisions. An agent that ignores the STOP message keeps being refused by the original gate and burns tokens; stopping it outright needs the follow-up in Alternatives 6.
- Counts are per session and per feedback dir, so a `cd` into another project in one session splits the counters.
- A prompt in any session of the project resets a loop (the prompt log has no session id), which can release early; the result is only that the STOP message repeats later.
- Parallel tool calls can race on the state file and miscount by one.
- Host-side permission denials and a person's "no" are invisible to this guard.
