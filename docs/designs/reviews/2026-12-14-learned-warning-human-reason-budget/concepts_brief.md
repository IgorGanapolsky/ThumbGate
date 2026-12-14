# Concepts brief: learned warnings quote only the person's reason, and the whole quote survives the clip

Elephant brainstorm, autonomous run (no one to ask); assumptions are listed and drawn from the repository.

## Problem in one line
PR #6320 made learned-rule warnings quote a reason, but (1) the reason can come from an automated feedback row and be presented as the person's words, and (2) for a long command plus a long reason, the warning formatter's 300-character clip can cut the closing quote and the "ask first" instruction.

## Evidence
- Agent-arm benchmark (haiku, 3 trials): ThumbGate-only arm repeated 6/30 before #6320 and 3/30 after; CLAUDE.md arm 0/30 both times. The reason matters to the agent.
- `scripts/auto-promote-gates.js` `personReason()` reads every entry in the group, newest first, including automated rows (`groupNegativeFeedback` includes them; `humanCount` is counted separately with `human-feedback.isCountedHumanFeedback`).
- `scripts/gates-engine.js` builds the warning as `clipWarning(gate.message + mode note)` with `WARNING_TEXT_LIMIT = 300` (lines ~511-517, 567, 4107). The `[GATE:id]` prefix is outside the clip.

## Concepts considered
1. Filter reasons to counted human feedback only. Chosen: honest attribution is the point of quoting.
2. Budget the message so `gate.message <= 290` characters: shrink the reason first (to a floor), then the displayed command (to a floor), keeping the closing quote and instruction intact. Chosen.
3. Raise or restructure `clipWarning` in `gates-engine.js` so the reason is never clipped. Rejected for now: `gates-engine.js` is a human-review path, and the budget in the producer is enough.
4. Put the reason before the command in the message. Rejected: tests, `public/demo.html` and exports parse `action: "<command>"`.

## Assumptions
- Shorter wording, `. The person said: "<reason>". Ask them first.`, keeps the meaning and saves 28 characters.
- Displaying a shortened command in the message text is harmless: matching uses `gate.pattern` and `gate.intent`, never the message.
- A gate with no countable human reason keeps today's message unchanged.
