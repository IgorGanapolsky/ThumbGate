# Repeat-refused-action escalation (loop guard)

Status: draft v3 for Goldfish review. Author: Claude (Elephant), 2026-12-08. History: v1 proposed a new deny gate; the adversarial review showed a second deny adds nothing (the original gate already refuses every identical retry) and would block that gate's own unblock flow. v2 became wording-only but hooked the wrong place. v3 hooks where `probe-storm` hooks.

## Problem

An agent whose tool call ThumbGate refused often sends the identical call again, then again, burning tokens and the person's patience. The refusal works: the same gate refuses each identical retry. What fails is the message: every refusal reads like the last, so nothing tells the agent "you are in a loop, stop and ask".

Terms:
- **Refusal**: a hook output whose `hookSpecificOutput.permissionDecision` is `"deny"` (what `formatOutput` in `scripts/gates-engine.js` emits). Only refusals ThumbGate's own hook emits are visible. A Claude Code permission-rule denial or a person's "no" at a permission prompt never reaches ThumbGate.
- **Gate**: a ThumbGate rule; its id is the first `[GATE:<id>]` tag at the start of the refusal reason.
- **Attempt key**: the identity of "the same call" (see Plan).
- **Person turn**: a user prompt logged by the UserPromptSubmit hook in the project feedback dir; `lastUserTurnAt` in `scripts/auto-promote-gates.js` reads it.
- **Hook output budgets**: `warn-budget` and `context-budget` trim repeated warnings and lesson text after the engine answers.

`repeat-after-deny` exists but only after a person thumbs-downs "retried a denied action without my yes", and it denies the first retry. `probe-storm` (`scripts/probe-storm-gate.js`) counts *distinct* calls that trip guards, to catch an agent rewording around refusals. Nothing counts *identical* refused retries for a brand-new user.

## Goals and non-goals

Goals: make a loop of identical refused calls visible to the agent after the second refusal and unmissable after the Nth; need no prior feedback; add no new refusal; be measurable.
Non-goals: refusing anything new; linking reworded or cross-tool retries (that is `probe-storm`); seeing host-side permission denials; halting the agent (the engine's existing `endTurn` result already sets `continue:false`; using it here is a follow-up once the loop data shows wording is not enough).

## Plan

**No new refusal.** A guard module wraps the final hook output in `scripts/gate-check-core.js`, the real hook path, using the same two-step shape as `probe-storm` there: `observe(output, ctx)` runs on the engine output before the warn and context budgets (so the count sees every refusal), and `apply(output, state, ctx)` runs after them (so the budgets cannot trim the escalation). The decision, gate id and approval hints of the refusal are unchanged. Everything fails open: any error returns the output unchanged.

**Covered paths.** The normal hook path (`gate-check-core` after `runAsync`). Not covered, stated on purpose: the operator hotfix bypass (`THUMBGATE_HOTFIX_BYPASS=1`), the time-budget fallback, the Cursor, Freehand and PAX shell gates, and MCP `gate_check` dry runs. None of them reach the new code, so dry runs never count.

**Attempt key** (`attemptKey`): `callDigest(toolName, toolInput)` from `scripts/auto-promote-gates.js` (the exact command for shell calls, the sorted input otherwise), so a refused edit that is then corrected has a new key. The wording says "this exact call" and means it.

**State.** `repeat-refused-loop-state.json` under the same cache dir `probe-storm` uses, written to a pid-suffixed temp file then renamed. Entries `{ sessionId, key, count, gates[], at }`, at most 200, least recently updated evicted, entries older than 24 hours dropped. A separate per-session record `{ sessionId, total, at }` is stored outside that list so eviction cannot reset it. Session id is `session_id`, `sessionId` or `conversation_id`; none means a no-op.

**Counting** (`observe`):
- Allowed call whose key has an entry: remove the entry. If the state file does not exist the allowed path returns immediately (one `existsSync`), so a normal allowed call pays nothing.
- Refusal: `count += 1` for the key, add the gate id to `gates[]` (a different gate on the same key keeps counting), `total += 1`.
- Not counted and not annotated, and they leave existing entries alone: refusals with an approval path (an "Approval request:" admin-override deny, a secret deny that issued an approve-once code, "APPROVAL REQUIRED") and thumbs-down holds. `ask` outputs are neither.
- A person turn newer than an entry's `at` resets that entry on read. If no prompt is logged at all, that reset never applies. `total` is never reset by a person turn (it covers key cycling) and expires after 24 hours.
- "Count" is refusals of this exact call in this session since the last allow of it or person turn. It is not "in a row" in time.

**Escalation** (`apply`), N = `THUMBGATE_REPEAT_LOOP_MAX` (integer, default 3, clamped to 2..20), c = this key's count:
- c < 2: nothing.
- 2 <= c < N: "This exact call was refused c times (gates: X). Change the approach instead of retrying."
- c >= N: for a refusal that already carries a clear path (an `Approve: npx thumbgate unblock ...` line): "Refused c times (gates: X). Run the Approve command above or change the approach; do not resend it unchanged." Otherwise: "STOP: refused c times (gates: X). Do not send this call again. Try a different action or tell the person what you need; their next message resets this."
- With N = 2, c = 2 is already the c >= N text. With N = 20 the first message is at c = 2 and the strong one at c = 20.
- Separately, when `total` reaches a multiple of 10: "10 refused calls this session. Pause and ask the person." If both apply, both sentences are added in one line.

The sentence is plain ASCII, no newlines, inserted after the first line of the refusal reason so the last line (the machine-readable hold JSON that `scripts/hold-record.js` documents, and any trailing upsell text) stays last and `^\[GATE:` still starts the reason.

**Controls and records.** `THUMBGATE_REPEAT_LOOP=off` disables it. It writes to its own `repeat-refused-loop.jsonl` (not `recordStat`, so `stats.byGate` and dashboards are untouched), one line per escalation step change (c = 2, c = N, then every N more) and one `loop-ended` line when an allowed call clears an entry, capped at 1,000 lines. No gate stat, no `unblock` flow, not added to `DEFAULT_HARD_BLOCK_GATE_IDS`.

**Measuring.** From the jsonl file: loops reaching 10 or more refusals of one exact call per week (target near zero); share of loops that end (`loop-ended`) within 3 refusals after the c = N message; share that end by a person turn instead. No false-positive metric: nothing new is refused.

## Alternatives

1. **A new default deny gate after N identical refusals** (draft 1). Rejected: the same gate already refuses every retry; it would run after the early-return floors so the loops that matter never reach it; a member of `DEFAULT_HARD_BLOCK_GATE_IDS` cannot be unblocked; at count N it would pre-empt the original gate's own override and approve-once flows.
2. **Extend `probe-storm`.** It counts distinct calls over a window and needs 2 or more distinct gates; an identical-call count has a different key and a different message. Composing is cheap (same `observe`/`apply` slots), merging would blur two designs.
3. **Block on the first retry by default** (`repeat-after-deny`). Rejected as a default: blocks legitimate single retries and drives workarounds.
4. **Count every repeated tool call, refused or not.** Rejected: polling and test reruns are legitimate.
5. **Ask a model whether the agent is looping.** Rejected: probabilistic, not auditable.
6. **`permissionDecision: "ask"` on repeats.** Not adopted: the official hooks page lists `ask` but does not say what it does in non-interactive runs.
7. **Halt with the engine's `endTurn` result after N.** Follow-up, see non-goals.

## Files

- `scripts/repeat-refused-loop.js` (new): `attemptKey`, state and jsonl helpers, `observe`, `apply`.
- `scripts/gate-check-core.js`: call `observe` next to the `probe-storm` observe and `apply` before the final return, both in try/catch that falls back to the unchanged output.
- `tests/repeat-refused-loop.test.js` (new).
- `tests/public-core-boundary.test.js`, `tests/public-bundle-ratchet.test.js`: raise the ceilings by one for the new packaged script.
- `.changeset/repeat-refused-loop.md` (new).

## Detailed Implementation Plan

1. `observe(output, { sessionId, toolName, toolInput, env })`: return null when disabled, when there is no session id, or (allowed output) when no state file exists. Parse the output as JSON; refusal means `hookSpecificOutput.permissionDecision === 'deny'`; read the reason from `permissionDecisionReason`. Return `{ key, count, total, gates, strong }` or null.
2. State updates are read-merge-write with temp-file rename; an unreadable file counts as empty and the next write replaces it. Parallel batches can miscount by one, which only moves a message one step.
3. `apply(output, state, { env })`: build the sentence from the table, insert it after the first line of the reason, re-serialize. A reason with no newline gets the sentence appended after one space.
4. `gate-check-core.js`: after `probe-storm` observe, `let loop = null; try { loop = require('./repeat-refused-loop').observe(output, ctx) } catch {}`; before each return of the budgeted output, apply `probe-storm` first then the loop guard.
5. Tests: key (same command same key, different edit content different key); the table for N = 2, 3 and 5; a second gate on the same key keeps counting; an allowed call clears; a person turn resets and no logged prompt does not; `total` fires at 10 and 20 and survives eviction; approval-path, hold and `ask` outputs untouched and not counted; no session id and the `off` switch; `conversation_id` works; corrupt state file; the hold JSON stays the last line and the output still parses as JSON with the same decision and gate id; the allowed path with no state file does no work; MCP dry-run path (`gate_check`) never counts.

## Accepted trade-offs

- It changes words, not decisions. An agent that ignores the STOP line keeps being refused by the original gate and burns tokens; stopping it outright needs the `endTurn` follow-up.
- Reworded or cross-tool retries start new keys; `total` and `probe-storm` are the net for those.
- A prompt in any session of the project resets entries (the prompt log has no session id), which can only repeat a message later.
- Counts are per session and per cache dir; parallel tool calls can miscount by one.
- Calls that bypass `gate-check-core` (hotfix bypass, time-budget fallback, Cursor, Freehand and PAX gates) are not covered.

## Review log (not a stamp)

Three Goldfish rounds on 2026-12-08. Round 3 comprehension: GO. Round 3 adversarial: NO-GO, one Blocker: the default Claude Code plugin install registers `scripts/hook-pre-tool-use.js` (hooks/hooks.json), which never reaches `gate-check-core`, so a guard placed there would miss the main install path; plus Majors on output fields kept in sync (`reason`, `permissionDecisionReason`, `stopReason`), probe-storm trailing text, duplicate store versus the `repeat-after-deny` state, and hot-path cost. Decision: parked, not stamped. Before any rebuild, measure which install modes reach which code, and consider adding the count to the existing `repeat-after-deny` state instead of a second store.
