# Learned warnings: quote only the person's reason, and keep the whole quote inside the 300-character clip

Author: Claude (autonomous run for Igor). Status: proposed. Follows PR #6320. Brief: `docs/designs/reviews/2026-12-14-learned-warning-human-reason-budget/concepts_brief.md`.

## Problem

PR #6320 changed `buildGateRule()` in `scripts/auto-promote-gates.js` so a learned rule's warning ends with the reason typed with the thumbs-down. The agent-arm benchmark backs this up: Claude Haiku repeated the mistake 6/30 times with the old warning and 3/30 with the new one, while the same reason in CLAUDE.md held at 0/30. Two defects remain, both found by the Codex review of #6320:

1. **Wrong attribution.** `personReason(g, executable)` walks every entry in the command group, newest first. Groups include automated negative rows (scripts, agent self-reports). A newer automated `whatWentWrong` can be quoted as "the person said", which misrepresents the user.
2. **Clipped instruction.** `scripts/gates-engine.js` clips `gate.message + mode note` at `WARNING_TEXT_LIMIT = 300` (`clipWarning`). With a 120-character command and a 100-character reason, the gate message alone passes 300, so the closing quote and the "ask first" instruction are cut, leaving the agent an unfinished sentence.

The #6320 change also crossed the 20-line threshold that `AGENTS.md` sets for gate logic without a design doc (the CI policy's area list does not include this file, so the check passed). This doc covers the #6320 change and this follow-up together.

## Goals and non-goals

Goals: quote only reasons a person typed; guarantee the quoted reason and the instruction survive the clip for every gate id and command length; leave messages unchanged when there is no human reason.

Non-goals: changing `gates-engine.js` or `WARNING_TEXT_LIMIT`; changing matching (`pattern`, `intent`); showing the learned reason when a built-in gate also matches (separate change, human-review path).

## Proposed design

1. `personReason(g, executable)` only considers entries where `human-feedback.isCountedHumanFeedback(entry)` is true: the same test that sets `humanCount`, which decides whether a thumbs-down earns a block. It keeps the current cleaning: strip a leading thumb, collapse whitespace, strip trailing `.!;,`, skip text under 4 characters or equal to the command. The 100-character pre-cap stays.
2. New pure function `learnedMessage({ kind, context, occurrencesText, windowDays, why })` returns the gate message:
   - no `why`: exactly today's text, `Auto-promoted ${kind}: "${context}" (${occurrencesText} in ${windowDays} days)`.
   - with `why`: `Auto-promoted ${kind}: "${cmd}" (${occurrencesText} in ${windowDays} days). The person said: "${reason}". Ask them first.`
   - Budget `MESSAGE_BUDGET = 290`, leaving 10 characters for count growth (1 to 4 digits) and for `describeAsFlagged` rewording. If the message is too long, shorten the reason first, down to a 40-character floor (cut, then `...`). Then shorten the displayed command, down to a 40-character floor. The closing quote and `Ask them first.` are never cut. The largest fixed text is about 75 characters, `kind` is at most 29, and the floors total 80 plus 3, so the floors always fit under 290.
3. `buildGateRule()` calls `learnedMessage`. The warn-to-block refresh path already rebuilds a message that starts with `Auto-promoted ` through `buildGateRule()`, so stored gates pick up the format on their next promotion pass.
4. Homepage teach demo (`public/index.html`): `said()` produces the new wording. The demo already clips at 300 like the engine.

## Detailed Implementation Plan

1. `scripts/auto-promote-gates.js`
   - `personReason`: add `if (!require('./human-feedback').isCountedHumanFeedback(e)) continue;` at the top of the entry loop.
   - Add `const MESSAGE_BUDGET = 290; const REASON_FLOOR = 40; const COMMAND_FLOOR = 40;` and `function shorten(text, max)`, which returns `text` when it fits, else `text.slice(0, max - 3) + '...'`.
   - Add `learnedMessage(...)` as above: compute `fixed = message length with empty cmd and reason`, then `room = MESSAGE_BUDGET - fixed`. Give the reason `min(len, max(REASON_FLOOR, room - cmd.length))`, then the command `max(COMMAND_FLOOR, room - reason.length)`.
   - `buildGateRule`: replace the `suggestedMessage` template with `learnedMessage({ kind, context, occurrencesText, windowDays: WINDOW_DAYS, why })`.
   - Export `learnedMessage` and `MESSAGE_BUDGET` (already exports `personReason`).
2. `public/index.html`: `said()` returns `'. The person said: "' + lastWhy + '". Ask them first.'`.
3. Tests
   - `tests/learned-warning-says-why.test.js`: (a) an automated row newer than the human row is not quoted, the human reason is; (b) only automated rows gives no reason and the old message format; (c) property: for `kind` in all four kinds, commands of 4/40/120 characters, reasons of 4/60/100 characters and counts 1 and 9999, `learnedMessage(...).length <= 290`, it ends with `". Ask them first.`, and the reason clause is present; (d) the existing real PreToolUse run checks the new wording on an exact and a reworded repeat.
   - `tests/teach-demo.test.js`: `SAID` and the `said()` string use the new wording.
4. `.changeset/learned-warning-human-reason-budget.md` (patch).

Rollout: the change ships in the next daily deploy and npm release. It is reversible by revert; no stored data migration (old gates keep their old message until refreshed, which only affects wording).

## Alternatives considered

- **Raise `WARNING_TEXT_LIMIT` or make `clipWarning` keep the reason clause.** This fixes the clip for every gate type, but it edits `scripts/gates-engine.js` (a human-review and design-review area) and changes every warning's length budget. Deferred.
- **Put the reason before the command.** It always survives the clip, but it breaks `action: "<command>"` parsing in `tests/team-rules.test.js`, `tests/auto-promote-regression-gate.test.js`, `tests/cloud-rules-export.test.js` and `public/demo.html`. Rejected.
- **Quote the reason only when `humanCount > 0`, from any row.** This still quotes automated text when a human row exists. Rejected for per-entry filtering.
- **Drop the reason when it does not fit.** This loses the signal the benchmark showed matters. Rejected for shortening.

## Risks

- A shortened reason can lose meaning. Mitigation: the reason is shortened only when the command and reason together pass the budget, and the floor keeps 37 characters plus `...`.
- Rows from before #5119 that are human but tagged automated will not be quoted (no reason shown). This is acceptable: wrongly showing no reason is safer than wrongly attributing one.

## Testing and measurement

Unit and property tests as listed above; `tests/teach-demo.test.js` checks the real hook output against the demo. After merge, `/agent-bench model=haiku trials=3` re-measures the agent effect.

## Files

- `scripts/auto-promote-gates.js`
- `public/index.html`
- `tests/learned-warning-says-why.test.js`
- `tests/teach-demo.test.js`
- `.changeset/learned-warning-human-reason-budget.md`
- `docs/designs/2026-12-14-learned-warning-human-reason-budget.md`
- `docs/designs/reviews/2026-12-14-learned-warning-human-reason-budget/concepts_brief.md`
- `docs/designs/reviews/2026-12-14-learned-warning-human-reason-budget/comprehension.md`
- `docs/designs/reviews/2026-12-14-learned-warning-human-reason-budget/adversarial.md`
- `docs/designs/reviews/2026-12-14-learned-warning-human-reason-budget/readiness.md`
