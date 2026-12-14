# A thumbs-down holds only an action the rated reply ran

Status: revision 1. Review process: `.claude/skills/design-review/SKILL.md`. Reports: `docs/designs/reviews/2026-12-14-thumb-attribution/`.

Terms. "Thumb" is a thumbs-down or thumbs-up the person gives to one assistant reply. "Hold" is a record in `send-gate-state.json` that makes the next matching tool call warn (default) or be refused (hard mode); `thumbgate holds` lists them. "Rated reply" is the assistant turn the thumb follows, read from the session transcript. "Action" is a tool call that send-gate recorded in `state.actions`, with its tool name and, for a shell command, a normalised `signature`. `scripts/send-gate.js` is the module that records actions and places holds.

## Problem

On 14 Dec 2026 a Claude Enterprise report (usefulness 35/100) said: the person's thumbs-down was about holding a Teams reply, and ThumbGate attached it to an unrelated shell function that fixed @mentions, and put a hold on that command. Cause: `placeHold` holds the LAST recorded non-read action inside a time window, whatever the thumb rated. A thumb on words alone, or on a different action, holds an innocent call. The lesson the hold teaches is then wrong too.

## Goals and non-goals

Goals: a thumbs-down holds only an action that the rated reply ran; when the rated reply ran no recorded action, nothing is held; the confirmation line names the reply the thumb attached to. When no transcript is available the old behaviour stays.

Non-goals: changing what a thumbs-up releases; changing which tools count as read-only; the lesson record itself (feedback-loop already attaches `ratedTurn`); lesson relevance; holds that "cover the kind of action criticised".

## Plan

1. `bin/cli.js` `applyThumbHold`: on a thumbs-down, read the rated reply with `thumbs-up-pattern.ratedTurn(transcriptPath, { signal: 'down' })` (transcript path from the hook payload `transcript_path`, now returned by `extractPromptEnvelope` as `transcriptPath`, else `CLAUDE_TRANSCRIPT_PATH`, else `findTranscript`). Pass its `calls` (`{ name, summary }`, summary being the command, file path or URL, up to 400 characters) as `ratedCalls` to `placeHold`. Any error leaves `ratedCalls` undefined.
2. `scripts/send-gate.js` `placeHold({ ..., ratedCalls })`: when `ratedCalls` is an array, keep only recent actions that `ranInRatedTurn` accepts: same tool name, and for a shell action with a signature the same acting words (`sameAction(action.signature, shellSignature(call.summary))`). If none remain, return null (no hold). If the remaining actions without a signature name more than one chat key (two sends by the same tool to different chats), return null: the thumb cannot be tied to one. Otherwise the existing logic holds the latest remaining action. When `ratedCalls` is not an array, nothing changes.
3. Confirmation line: `Attached to the reply "<first 100 characters>".` on a hold, and `thumbs-down received. Attached to the reply "...". No action that reply ran is held.` when nothing is held.
4. `scripts/feedback-sanitizer.js`: `extractPromptEnvelope` also returns `transcriptPath`.

## Alternatives

1. Keep holding the last action (status quo). Rejected: it is the reported bug.
2. Store a reply id on every recorded action at record time. Rejected for now: the PreToolUse hook does not know the reply id, and the transcript is already the source for the rated reply.
3. Hold nothing on a thumbs-down (feedback only). Rejected: holds did make the agent stop and re-read (same report, "what worked").
4. Match by time only (actions after the previous prompt). Rejected: actions from an earlier reply in the same turn window still match, and two replies can fall inside the 30-minute window.

## Risks

A transcript summary is truncated to 400 characters and a shell command is compared by its acting words, so a long command can differ in text but match in signature, which is intended. A reply whose tool calls are all reads (never recorded as actions) holds nothing, which is intended. A call the transcript shows but send-gate never recorded (a gate refused it before recording) holds nothing. The hold is advice by default, so a wrong decision costs a warning, not a blocked call.

## Files

- `scripts/send-gate.js` (edit: `ranInRatedTurn`, `placeHold`)
- `bin/cli.js` (edit: `applyThumbHold`)
- `scripts/feedback-sanitizer.js` (edit: `transcriptPath`)
- `tests/thumb-attribution.test.js` (new, 6 tests)
- `package.json` (edit: test wired into `test:field-reports`)
- `.changeset/thumb-attribution.md` (new)
- `docs/designs/2026-12-14-thumb-attribution.md` and `docs/designs/reviews/2026-12-14-thumb-attribution/` (new)

## Detailed Implementation Plan

1. Add `ranInRatedTurn` before `placeHold`; add `ratedCalls` to its options and the filter and ambiguity check described above.
2. Read the rated reply in `applyThumbHold`; build the confirmation text.
3. Return `transcriptPath` from `extractPromptEnvelope`.
4. Tests: a thumb on a reply that ran a different command, or no tool, holds nothing; a thumb on the rated command holds it, even when a later command exists; two chat sends in different chats hold neither; no `ratedCalls` keeps the old behaviour. Run `node --test tests/thumb-attribution.test.js tests/hold-*.test.js tests/thumbs-down-loop-e2e.test.js tests/field-report-regression.test.js`.

## Accepted trade-offs

When two sends by one tool go to different chats and the transcript summary carries no chat id, no hold is placed even though one of them may be the rated one. A missed hold costs a warning that would have been shown; a wrong hold costs a warning on an innocent call and a wrong lesson, which the report named as the worse outcome.
