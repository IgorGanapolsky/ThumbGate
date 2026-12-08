# Concepts brief: default repeat-refused-action loop gate

Autonomous run, so the Elephant answered its own questions from the repository and project memory. Assumptions are listed at the end.

## Idea
Claude Code (and other agents) sometimes resend the same refused tool call dozens of times in one session. The trigger is the first long session, which is where a user decides whether a gate is worth keeping. ThumbGate already has `repeat-after-deny`, but it only exists once a person has thumbs-downed that behavior, and it blocks on the first retry. A new user has no such learned rule yet, so the loop is unguarded exactly when it matters.

## Concepts
- **Attempt key**: the identity of "the same action". Shell: the command. File edits: tool plus file path (the new text is reworded on every retry). Anything else: the existing call digest.
- **Refusal**: any deny the hook emits, remembered with the id of the gate that refused it.
- **Loop**: the same attempt key refused by the same gate N times in one session with no new person turn in between.
- **Warn first, block later**: attempts 2..N get an advisory that names the count and says what to do instead. Only attempt N+1 is denied. This is the answer to the verifier-tax problem: a hard stop on the first retry teaches an agent to hunt for workarounds.
- **Release**: any new person prompt resets the counter (same rule `repeat-after-deny` uses).

## Constraints
- Deterministic and auditable: pure counting, no model call, every warn and block is a recorded gate stat with the key, count and refusing gate.
- Local files only, best effort: a broken state file never blocks the agent.
- Free tier safe: the gate is default-on, does not consume one of the 3 learned-rule slots, and can be turned off with `THUMBGATE_REPEAT_LOOP=off`.
- Measure false positives: record `warn`, `block`, and `released-retry` (the same key tried again after a person's turn and then allowed).

## Assumptions
- N defaults to 3 refusals (so the 4th identical attempt is denied), configurable with `THUMBGATE_REPEAT_LOOP_MAX`.
- Same-denial means same refusing gate id, parsed from the `[GATE:<id>]` tag already in every deny reason.
- The existing `repeat-after-deny` learned gate keeps its stricter behavior and runs first.
