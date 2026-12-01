# Concepts brief: refuse unproven sends as a person, one-thumb blocks, honest repeat counting

Elephant: Claude, thread "Prove ThumbGate prevents repeat mistakes", 1 Dec 2026. No one was available to answer brainstorm questions (Igor's standing order the same day: "make all decisions yourself", "get to 100/100"), so the answers below are assumptions taken from the repository and project memory.

## Inputs

- An outside review of the proof scorecard (relayed by Igor, 1 Dec 2026) listed six faults. This change takes three:
  1. A message sent as Igor with no evidence file from the claim gate is only warned. It should be refused, on the outbound-send floor that `thumbgate unblock` cannot lift.
  5. 24 of 37 thumbs were guesses (`auto-capture-fallback`), so the 41% approval was not Igor's.
  6. The self-review printed "repeat misses 0 per 100" on a day the agent repeated a mistake to the same person twice.
- The first measured scorecard on Igor's Mac (1.63.0, 1 Dec 19:25 UTC) scored 35/100. Bar 1, repeat rate, read 8 of 18 lessons came back (44.4%), "ThumbGate stopped every try on 0 of 8". Learned gates only warn since the 1 Dec hard-block cut (#5424), except a command thumbed down twice by the person (#5513).
- Igor, 1 Dec: never read his employer (ECI) work under `~/workspace/projects`, including its `.thumbgate` logs.

## Assumptions

- "Sent as Igor" means posted with a person's user token: Microsoft Graph chat/channel message endpoints (Graph app tokens cannot post to chats outside migration) and Slack `chat.*` calls carrying a user token (`xoxp-`, `$SLACK_USER_TOKEN`, `as_user=true`). Bot webhooks are not "as a person" and keep the existing warn-only `outbound-chat-send`.
- "Evidence file from the claim gate" means a non-empty file whose path was passed as `--evidence` when the condition was satisfied (`satisfy_gate` / `scripts/gate-satisfy.js`). Free text is not a file.
- One thumbs-down from the person on the command its rated turn ran (#5497 binds a thumb to that turn) is precise enough to refuse the next run, because the regression check (Self-Harness stage 3) still drops a rule that would have blocked past safe calls to warn, and `thumbgate unblock` stays available and is counted by bar 3 (false blocks).
- Guessed thumbs stay in the log (they are useful for distillation) but leave the default counts.

## Out of scope

Items 2 to 4 of the outside review (they belong to other threads), binding the evidence file's content to the message text, and bar 2 (a check for every thumbs-down).
