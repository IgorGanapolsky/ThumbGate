# A thumbs-down holds only an action the rated reply ran

Status: revision 5 (read-only and per-chat handling, inline hashes kept, send-hold trade-off stated, reported case replayed in a test). The adversarial round-3 review's open items are accepted below under "Accepted trade-offs"; upstream allows one re-audit per stage, so this is the final text. Process: `.claude/skills/design-review/SKILL.md`. Reports: `docs/designs/reviews/2026-12-14-thumb-attribution/`.

## Terms

- Thumb: a thumbs-down (or thumbs-up) the person gives to the assistant's last reply, caught by the UserPromptSubmit hook (`thumbgate hook-auto-capture`).
- Hold: a record in `send-gate-state.json` that makes the next matching tool call warn (default) or be refused (when the person sets `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold` or strict mode). `thumbgate holds` lists holds, `thumbgate holds release` clears them, `thumbgate holds off` turns thumbs-down holds off.
- Action: a non-read tool call that `scripts/send-gate.js` recorded in `state.actions` with its tool name, a `chatKey` for chat sends, and, for a shell command, a `signature` (the acting words, built by `shellSignature`; an inline script's signature ends in ` #<10 hex>` hashing its code). `sameAction(held, current)` is true when any signature line of one starts with, or equals, a line of the other.
- Window: only actions from the last 30 minutes (`LAST_ACTION_WINDOW_MS`) can be held.
- Rated turn: everything the assistant did between the person's previous prompt and the thumb, read from the session transcript by `thumbs-up-pattern.ratedTurn(path, { signal: 'down' })`: `reply` is its last text block, `calls` is every tool call as `{ name, summary }` where summary is the command, file path, URL or path cut to 400 characters. It is "known" when it has a reply or at least one call.
- Lesson: the record `feedback-loop` writes for a thumb. This design does not change it.

## Problem

On 14 Dec 2026 a Claude Enterprise field report (usefulness 35/100, the person's own account) said the thumbs-down was about holding a Microsoft Teams reply, yet ThumbGate attached it to an unrelated shell function that fixes @mentions and held that command. Cause: `placeHold` holds the last recorded non-read action inside the window whatever the thumb rated. A thumb on words, or on another action, holds an innocent call and teaches a wrong lesson. In the reported case the rated reply ran no shell function and sent no chat message, so after this change the thumb holds nothing and the confirmation names the reply it attached to.

## Goals and non-goals

Goals: a thumbs-down holds only a recorded action that the rated turn also ran: same tool, and for a shell command the same acting words; when it ran none, nothing is held; the confirmation line names the reply the thumb attached to. When the rated turn is unknown (no transcript, a read error, no turn with a reply or call) the old latest-action behaviour stays.

Non-goals: what a thumbs-up releases; which tools count as read-only; the lesson record; lesson relevance; making holds cover "the kind of action criticised" (the report's idea of holding all sends, not just the exact one).

## Plan

1. `bin/cli.js` `applyThumbHold`: on a thumbs-down read the rated turn (transcript path from the hook payload `transcript_path`, which `extractPromptEnvelope` now returns as `transcriptPath`, else `CLAUDE_TRANSCRIPT_PATH`, else `findTranscript`). `send-gate.ratedAttachment(rated)` returns `ratedCalls` (the turn's calls, only when the turn is known) and `ratedReply` (first 100 characters of the reply, already redacted by `oneLine`). Any error, or an unknown turn, leaves `ratedCalls` undefined.
2. `scripts/send-gate.js` `placeHold({ ..., ratedCalls })`: when `ratedCalls` is an array keep only window actions that `ranInRatedTurn` accepts. Same tool name is required. For a shell action with a signature and a transcript summary, `sameAction(action.signature, shellSignature(summary))` must hold, with the inline-code hash suffix kept (a complete summary reproduces it; stripping it would make every inline script of one interpreter match). A summary of 400 or more characters was cut and cannot be compared or judged read-only, so it matches by tool name. A complete rated shell call that only reads is ignored. If none remain return null. If the remaining chat sends (signature-less actions with a `chatKey`) name more than one chat, return null: the thumb may be about those sends and must not fall through to another action the same turn ran. Otherwise the existing logic holds the latest remaining action. Without `ratedCalls` nothing changes.
3. Confirmation: `Attached to the reply "<100 characters>".` on a hold. When nothing is held, a reply is known and holds are active (`sendGate.holdsActive`: thumbs-down holds not switched off), the line reads `ThumbGate: thumbs-down received. Attached to the reply "...". No recorded action matched that reply, so nothing is held; say so if the thumb was about a send.` When holds are off nothing is printed.
4. `extractPromptEnvelope` returns `transcriptPath`.

## Alternatives

1. Keep holding the last action. Rejected: the reported bug.
2. Record the tool use id on every action and join it to the transcript's tool_use blocks (exact match, no heuristics). Not adopted now: it changes the recorded-action format and every hook path, and the hook payload's tool use id was not verified for all agents. It is the better long-term join and the first follow-up.
3. Hold nothing on a thumbs-down. Rejected: it would drop the 25 Nov 2026 protection that stops the next chat post after a thumb; the design keeps that protection when the rated turn did the send.
4. Match by time only (actions after the previous prompt). Rejected: it has the same weakness this design accepts for non-shell tools, without even a tool-name check, and the PreToolUse hook has no turn boundary.
5. Compare file paths and URLs for Edit, Write and fetch tools. Deferred, not rejected: the summary already carries them; see Risks.

## Risks

- Edit, Write and MCP tools carry no signature, so they match on tool name alone: a thumb can still hold an earlier Edit of another file from another reply inside the window. Deferred follow-up (alternative 5).
- Chat sends (MCP) have an empty summary, so no chat id can be compared. When the window holds sends to two different chats, nothing is held even if the rated reply sent to exactly one. This turns most chat-post holds off in busy sessions; accepted because the report named a wrong hold as worse than a missed one. Follow-up: put chat id fields into the summary and compare them.
- A long (400+ characters) rated shell call matches every earlier shell action by tool name, so a rated call that was never recorded as an action (a read-only pipeline, which is never recorded; a gate refused it first; a different session id) can hold an earlier unrelated command. Long reads such as a `gh api` or `rg` pipeline make this routine, not rare. Short commands compare exactly. Follow-up: store a short command prefix on each recorded action.
- A thumb on a text-only reply now holds nothing, including before a chat post the person meant to stop (the 25 Nov 2026 case: a thumb right after a bubble holds the next post). The confirmation says nothing was held so the agent and person see it. Accepted because a wrong hold teaches a wrong lesson; follow-up: keep the post hold when the person's words concern a send (`isAboutSend`).
- The transcript may lag the hook or use another agent's format, so the rated turn can be stale; no check of freshness is made. Only Claude Code transcripts are expected; other hosts that give no readable transcript keep the old behaviour.
- A hold is a warning by default, so a wrong decision costs a warning; in hard or strict mode it refuses a call until `thumbgate holds release`.
- The 30-minute window and the 2 MB transcript tail still apply: an older rated reply holds nothing new. Calls made by subagents appear in the parent transcript only if the parent recorded them.
- A tool name must be spelled the same in the transcript and in send-gate's record; `thumb-attribution.test.js` covers Bash, and the follow-up id join removes the assumption.
- The 100 reply characters shown to the agent are agent-written text; they pass the same redaction as other hook output.

## Files

- `scripts/send-gate.js` (edit: `ranInRatedTurn`, `ratedAttachment`, `holdsActive`, `placeHold`)
- `bin/cli.js` (edit: `applyThumbHold`)
- `scripts/feedback-sanitizer.js` (edit: `transcriptPath`)
- `tests/thumb-attribution.test.js` (new, 12 tests)
- `package.json` (edit: test wired into `test:field-reports`)
- `.changeset/thumb-attribution.md` (new)
- `docs/designs/2026-12-14-thumb-attribution.md` and `docs/designs/reviews/2026-12-14-thumb-attribution/` (new)

## Detailed Implementation Plan

1. Add `ranInRatedTurn`, `ratedAttachment`, `holdsActive` and the `ratedCalls` filter and ambiguity check to `scripts/send-gate.js`; export them.
2. In `applyThumbHold` use `ratedAttachment` and `holdsActive`, and build the confirmation text.
3. Return `transcriptPath` from `extractPromptEnvelope`.
4. Tests (12; the list below names the first ten, the last two pin the nearest replay of the report with a recorded send, a rated Teams send holds the send and not the mention-fix command (test 1 covers the no-send case of the Problem text, with a Read call), and that a rated read-only command is ignored): (1) a thumb on a different command holds nothing; (2) on a reply with no tool holds nothing; (3) on the rated command holds it; (4) with several commands only the rated one is held; (5) with no rated calls the latest is held; (6) two chats hold neither; (7) `ratedAttachment` treats no turn as unknown and text-only or tool-only turns as known; (8) a 400-character cut of a long inline script matches by tool, and of two short inline scripts only the rated one is held; (9) a rated read-only command holds nothing; (10) `holdsActive` is false when holds are off. Run `node --test tests/thumb-attribution.test.js tests/hold-*.test.js tests/thumbs-down-loop-e2e.test.js tests/field-report-regression.test.js`.
5. The `applyThumbHold` wiring itself is thin (read path, call helpers) and is covered by `thumbs-down-loop-e2e`; the decisions live in the tested helpers.

## Accepted trade-offs

- Alternatives 2 and 5 need the same additive change to the recorded action (a tool use id or a target path). It is deferred for cost, not rejected, and is the first follow-up; until then Edit, Write and MCP tools other than chat sends match by tool name. The transcript reader only understands Claude Code transcripts.
- The confirmation quotes 100 characters of the previous assistant reply. Other hook output (the held reason, lesson text) already puts text from the transcript in front of the agent; the quote passes the existing secret redaction (`oneLine` in `thumbs-up-pattern`) but no injection filter. Accepted as low risk because the text is the agent's own earlier reply.
- Ordering: `ratedTurn` with `signal: 'down'` skips the thumb prompt itself and takes the last answered turn; if the transcript has not been flushed yet the previous turn is used, and no freshness check is made.
- Wiring tests: `applyThumbHold` is not unit-tested; its decisions live in `ratedAttachment`, `holdsActive` and `placeHold`, which are. A CLI-level test is a follow-up.

Missed holds for two-chat windows and name-only matching for Edit, Write and MCP tools (see Risks) are accepted: both only add a missed warning, while the old behaviour held and taught the wrong thing. The tool-use-id join and chat-id comparison are named follow-ups, not part of this change.

<!-- design-review
verdict: GO
doc_sha256: 25ef157624bd73d03cfd56a00916a0f0187dfc1c3111c0b25ab4c4d72de776ab
author_run: session_01XTbxEWPGkZqm9wwv53r8m4
stamped_at: 2026-12-14T19:25:49Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-14-thumb-attribution/comprehension.md
report_sha256 comprehension: d0837afab88877c6d0747f355f2a99eda7b879d02e7adf0cdc33b83edf9e3c4f
review adversarial: docs/designs/reviews/2026-12-14-thumb-attribution/adversarial.md
report_sha256 adversarial: 7c8e3feb1d8f1d054ddee7c6317bc81f2828884515fe6400902c56330738ba8e
review readiness: docs/designs/reviews/2026-12-14-thumb-attribution/readiness.md
report_sha256 readiness: 3a2ff2d1f010e60cd7d9e1a01028c7805056417c6fe24ca1573b34c04b399b58
-->
