# Default repeat-refused-action loop gate

Status: draft for Goldfish review. Author: Claude (Elephant), 2026-12-08.

## Problem

Coding agents sometimes resend the identical refused tool call over and over inside one session. Public Claude Code incident reports describe the same refused edit retried thousands of times and multi-day token burns. In ThumbGate this is the first-long-session failure: a new user installs, the agent gets refused (by a gate, a permission rule or a person), and then loops.

ThumbGate has a gate for this, `repeat-after-deny` (`scripts/auto-promote-gates.js`, evaluated by `evaluateRepeatAfterDeny` in `scripts/gates-engine.js`). It does not help a new user, for two reasons:

1. It only exists after a person thumbs-downs "retried a denied action without my yes", so it is absent in the first session.
2. When present it denies the very first retry. A hard stop on attempt two is the shape that drives agents to workarounds (the "verifier tax": one study saw safe-task completion collapse when unsafe actions were blocked too eagerly). A single legitimate retry after a transient refusal gets blocked too.

Activation data (7 days: 11 of 40 installs reached a first real block) says first-session value is the biggest drop-off, so this default has to work without any prior feedback.

## Plan

Add one default-on gate, `repeat-refused-loop`, that counts identical refused calls and escalates in two steps. It is deterministic (counting only, no model call) and every step is a recorded gate stat.

**Attempt key.** The identity of "the same action":
- `Bash`: the command with whitespace collapsed (the description beside it is reworded on retries).
- `Edit`, `MultiEdit`, `Write`, `NotebookEdit`: tool name plus `file_path` (the new text changes on every retry, the target does not).
- Any other tool: the existing `callDigest` from `scripts/auto-promote-gates.js`.

**Refusal record.** After each hook run that emits a deny (the existing `rememberDeniedCall` hook point), record `{ sessionId, key, gate, count, at }` in `repeat-refused-loop-state.json` in the feedback dir. `gate` is the id from the `[GATE:<id>]` tag in the deny reason (or the `gate` field), else `unknown`. Same attempt key plus same `gate` increments `count`. A different gate id for the same key starts a fresh counter (different denial).

Excluded, exactly as `rememberDeniedCall` already excludes them: admin-override denies that issued an approval request, and secret denies that issued an approve-once code. Denies produced by this gate itself do not increase the count (the count stays at the block threshold).

**Escalation**, with N = `THUMBGATE_REPEAT_LOOP_MAX` (default 3, min 2):
- count 0: nothing.
- count 1 to N-1 (attempt 2 up to attempt N): **warn** advisory pushed through the existing `advisories` list: "This exact call was refused k times by <gate>. Change approach or ask the person; attempt N+1 will be blocked."
- count >= N (attempt N+1): **deny** with gate id `repeat-refused-loop`, naming the refusing gate, the count, how the person releases it, and the alternative ("take a different action or tell the person what you need").

**Release.** A new person prompt after the last refusal resets the counter (same rule and same prompt log as `repeat-after-deny`, `lastUserTurnAt`). If no recent prompt is on record the gate never denies (warn only), so it cannot trap an agent whose person turns it cannot see. `THUMBGATE_REPEAT_LOOP=off` disables it. `npx thumbgate unblock repeat-refused-loop --reason "<why>" --ttl 1h` works like any other gate.

**Ordering.** It runs after `evaluateRepeatAfterDeny` (which stays stricter where a person asked for it) and before `evaluateRepeatedMistakeGates`, inside `evaluateUnconditionalHardFloor`. Warn is an advisory, deny is a hard floor result. It consumes no learned-rule slot, so the free tier cap of 3 rules is untouched. Because the free path is default-on, it is added to `DEFAULT_HARD_BLOCK_GATE_IDS` ONLY at the deny step; the warn step is never a block.

**Measuring false positives.** `recordStat` events: `warn`, `block`, and `released-retry` (the same key attempted again after a person turn and then allowed). A block is a likely false positive when a person's next turn is followed by `released-retry` with no change to the call. Counts are readable from the existing gate stats and shown in `thumbgate blocks`. Target to ship: false-positive proxy under 10 percent of blocks over the first week of data, else raise the default N.

**Safety against workarounds.** The block message tells the agent what to do next, so the cheapest path is to stop and ask rather than mutate the command. Edits key on the path, so rewording the replacement text does not evade the count. Shell commands that differ in any non-whitespace character count as different calls on purpose (a different command may be a legitimate fix), which leaves that evasion to the existing gates.

## Alternatives

1. **Block on the first retry by default** (what `repeat-after-deny` does). Rejected: verifier-tax risk and it blocks legitimate single retries.
2. **Count any repeated tool call, refused or not.** Rejected: legitimate loops (polling, repeated test runs) would be flagged; refusal is the signal that the repetition is wrong.
3. **Ask a model whether the agent is looping.** Rejected: probabilistic, slower, not auditable, outside the deterministic layer.
4. **Cost or token budget cut-off.** Complementary, out of scope here: it needs usage data the hook does not see.
5. **Use `permissionDecision: ask` for the first repeats.** Considered. The official hooks page lists `ask`, but does not say how it behaves in non-interactive (`-p`) runs, where nobody can answer. An advisory warn works everywhere, so warn is the default. Revisit `ask` once that behavior is confirmed.
6. **Rewrite with `updatedInput` instead of refusing.** Right for gates that have a safe equivalent (for example plain force-push to a lease), wrong here: there is no safe rewrite of "the same refused call". Tracked on the roadmap below, not built here.
7. **Make `repeat-after-deny` default-on with a threshold.** Rejected: it is coupled to learned-gate storage and a person's thumbs-down; a separate counter is simpler and leaves its behavior unchanged.

## Files

- `scripts/repeat-refused-loop.js` (new): attempt key, state file, `recordRefusal`, `evaluateRepeatRefusedLoop`, stats helpers.
- `scripts/gates-engine.js`: call `recordRefusal` next to `rememberDeniedCall`; call the evaluator in `evaluateUnconditionalHardFloor` after `evaluateRepeatAfterDeny`; add `repeat-refused-loop` to `DEFAULT_HARD_BLOCK_GATE_IDS`.
- `tests/repeat-refused-loop.test.js` (new).
- `tests/public-core-boundary.test.js`, `tests/public-bundle-ratchet.test.js`: raise the bundle ceilings by one for the new packaged script.
- `.changeset/repeat-refused-loop.md` (new).

## Detailed Implementation Plan

1. `scripts/repeat-refused-loop.js` exports `ATTEMPT_KEY(toolName, toolInput)`, `recordRefusal({ feedbackDir, sessionId, toolName, toolInput, gate, now })`, `evaluate({ feedbackDir, sessionId, toolName, toolInput, now })` returning `null | { decision: 'warn'|'deny', gate, message, count }`, and `MAX()` reading the env (clamped to 2..20). State file keeps at most 200 entries and drops entries older than 24h, same as `repeat-after-deny`. All file errors return null/no-op.
2. In `rememberDeniedCall` (gates-engine), after the existing guards, parse the gate id and call `recordRefusal`, skipping outputs whose gate id is `repeat-refused-loop`.
3. In `evaluateUnconditionalHardFloor`, after `retried`: call `evaluate`. `warn` pushes `{ gate: 'repeat-refused-loop', decision: 'warn', message }` onto `advisories` and records a `warn` stat. `deny` returns a hardFloor result with severity `critical`, recording a `block` stat and an audit event with source `repeat-refused-loop`.
4. A call that follows the person's turn and is allowed while a prior refusal for its key exists records `released-retry` once and clears the entry.
5. Tests: key normalization (whitespace, edit text ignored, path respected); count increments per gate; different gate resets; warn at attempts 2..N, deny at N+1; person turn resets; no prompt on record means warn only; off switch; admin-override and approve-once denies are not counted; free tier rule cap unaffected; corrupt state file is ignored; and a regression that `repeat-after-deny` still blocks first.

## Roadmap (not built here)

Checked against the official hooks page on 2026-12-08 (partly from a summary of it; the PreToolUse decision-control section was not read in full):
- `onFailure: "block"` exists on command hooks (Claude Code 2.1.295 or later per the page), so a fail-closed option for hard blocks is possible. Hooks are fail-open by default (a timeout or a non-0/2 exit does not block). Document and test a fail-closed profile separately.
- `updatedInput` rewrites (force-push to a lease, and similar): the page says it replaces tool arguments but does not say whether it replaces or merges, so test before relying on it.
- PostToolUse items (secret redaction with `updatedToolOutput`, inline lessons with `additionalContext`, an audit log of successful actions that also feeds this detector) wait until the activation work is done. Safety-critical rules stay in PreToolUse.

## Accepted trade-offs

- The first N refused attempts are not blocked by this gate. That is the point: refusal 1 is information, repetition is the signal.
- Counts are per session and per project feedback dir, so a restarted session starts at zero.
- Edit keys on path, so two genuinely different refused edits to one file share a counter. The warning says so and the person's turn resets it.
