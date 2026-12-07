# Claim-free chat replies need no evidence file (`outbound-message-as-user`)

Status: draft 7 (closed phrase list, three spellings, exact routing keys and id formats, exact tool names). Author: Claude (the Elephant, meaning the author who has the full context; the reviewers are fresh "Goldfish" sessions that see only this document; earlier drafts and review reports are in `docs/designs/reviews/2026-12-07-claim-free-chat-replies/`), 2026-12-07. Terms: the "person" is the human whose Teams or Slack account the agent posts from; "Igor" is the project owner. Area: gate logic (`scripts/gates-engine.js`).

## Problem

ThumbGate has a gate, `outbound-message-as-user`, for a chat message posted in a person's own name (a Teams or Slack
message sent from their account). Since 1 Dec 2026 it refuses such a send until the person's agent has written the
claims in the message down in a file and registered that file with `thumbgate satisfy --gate outbound_send_evidence`
(see `docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md`). The gate sits on the never-unblockable floor (the "block log" below is the append-only `.thumbgate` block log that `thumbgate` writes one line to for each blocked or exempted call; "satisfy" is the CLI step that registers an evidence file): the set of gate ids (`UNCONDITIONAL_HARD_FLOOR_GATE_IDS` and the default hard-block list in `scripts/gates-engine.js`) that `thumbgate unblock` and the warn-by-default posture cannot turn into a warning. The floor is about what happens when the gate matches a call. This change narrows what the gate matches; a call that does not match is simply not a send needing proof, the same as the existing `matched: false` for a shell command that only mentions a chat endpoint. The gate itself stays on the floor.

Two field reports on 6-7 Dec 2026 hit it from opposite sides:
- Cursor (rated ThumbGate 30/100): the hook "blocks work you already asked for, including Teams replies". A plain
  reply such as "Thanks, will do" has no claim in it, yet the gate refuses it until an evidence file exists. I
  reproduced this with a Teams MCP reply tool (the hook sees the tool name as `mcp__<server>__<tool>`, for example `mcp__teams__reply_to_message`, with input `{ text: "Thanks, will do" }`): it is denied.
- Claude Code (rated 35/100): the evidence file "verifies nothing"; the agent writes it itself.

The second point is real but is a larger redesign (check a claim against a source) and is not part of this change.
This change removes the false block, which is the cheap part of the first report: an acknowledgement with no claim has
nothing to prove.

## Goals and non-goals

Goals:
- A short chat message sent through a chat tool (not a shell call) that carries no factual claim passes the gate
  without an evidence file.
- Keep every message that is not plainly an acknowledgement behind the evidence file, exactly as before.

Non-goals: verifying evidence against a source; changing the shell (`curl`) path; moving the gate off the
never-unblockable floor; any other gate.

## Plan

In `scripts/gates-engine.js`, in `matchGate` (the function that decides whether a declarative gate matches a call, which is where
`outbound-message-as-user` already returns `matched: false` for a shell command that only mentions a chat endpoint),
add one more early return for this gate: when the tool is not `Bash` and the message body is a claim-free
acknowledgement, the gate does not match.

The decision is made on the whole call, not on one field. A call is an acknowledgement when all hold:
1. the tool name is a chat reply tool. `CHAT_SEND_TOOL_RE` accepts only a Slack or Teams MCP server (`mcp__<anything>slack|teams<anything>__<tool>`) whose tool is exactly one of `send|post|reply`, optionally `_to`, then `_`, optionally `chat_`, `channel_` or `thread_`, then `message` or `reply` (for example `send_message`, `post_message`, `reply_to_message`, `send_chat_message`), or a Microsoft 365 / Graph server's `send_chat_message` or `post_chat_message`. Every other name, including mail, file, upload, broadcast ("send_all_message", "post_to_everyone") and any shell or HTTP tool, is never exempt;
2. the call is flat. Every top-level key is exactly one of: a routing key (`chat_id`, `chatId`, `channel`, `channel_id`, `channelId`, `thread_id`, `threadId`, `message_id`, `messageId`, `reply_to_id`, `replyToId`, `conversation_id`, `conversationId`) whose value is in a known id format (a Teams `19:...@thread.<x>` id, a Slack channel/DM/user id such as `C0123456789`, a Slack timestamp such as `1700000000.123456`, a 10 to 19 digit message id, or a UUID); or the one message body, which is a string under `text`, `content`, `message`, `body`, `markdown` or `html`, or an object under one of those holding just one such string (Graph's `body.content`). Anything else (any other key such as `to`, `user`, `url`, `command`, `attachments` or a prose key, a number, boolean, array, deeper object or a second body string) means the shape is unknown and the gate applies as before;
3. the body, taken exactly as sent (no Unicode normalisation), is at most 60 characters and is one of a fixed set of phrases in one of exactly three spellings: all lowercase, first letter capitalised, or either with the pronoun written `I` (so "Thanks, will do", "thanks, will do" and "Thanks, I'll take a look." pass; "tHaNkS, wIlL dO" and "Thanks, Will do" do not). The phrases are: optionally "thanks" or "thank you", optionally followed by "so much", optionally followed by a comma and one of "will do", "on it", "noted", "got it", "I'll take a look" or "I will take a look"; or one of those five alone; and an optional final `.` or `!`. That is the complete set (`ACK_PHRASE_RE` in the code). The apostrophe must be the ASCII one: a curly apostrophe fails closed and needs the evidence file. There are no free words, names or digits, so there is nothing to put a claim, a link or an address in, and no letter or character is a free choice beyond the three spellings.

Phrases such as "will do", "on it", "got it" and "noted" are affirmative; read as a reply to "OK to deploy?" they would approve. They are kept because they are the replies the field report asked to allow (see Risks). This change also does not touch the separate `outbound-chat-send` gate (action `warn`, in `REQUEST_BODY_GATE_IDS`), so an acknowledgement still gets that warning, which never blocks; the false block the reports describe is the `outbound-message-as-user` denial.

An exempt send writes an `EXEMPT` line (gate, tool, tool input) to the block log. The gate-match function can run more than once for one send, so the line can repeat; nothing reads these lines automatically. They are an approximate audit trail, not a control. The exemption is checked before the gate's pattern runs (the order matters: it must not depend on the body being
scanned by `buildMatchSurfaces`).

This is a closed list on purpose. An earlier draft used a deny-list of claim words; both reviewers found that a status
in words nobody listed ("The build is green and production is healthy.", "Production is live.") passed. With an
allowlist an unrecognised word means the evidence file is required, so a claim cannot slip through in unlisted words.
The cost is that some harmless replies ("Sounds great, see you at the standup") still need the one-line evidence file;
the person or agent writes it as before.

If the check cannot decide, the gate applies as before. Other tool names that run shell commands reach the gate through
the shell-command path, because the gate's pattern matches shell text, not a body key; only tools that carry a chat body
get this exemption.

## Risks and mitigations

Threat model: a hijacked agent (prompt injection) that wants to send something in the person's name. Baseline today: it
can already write a file and run `thumbgate satisfy` itself (`bin/cli.js`, the satisfy command), because the evidence
file is written by the agent and checked only for existence and fingerprint, so the gate is a tripwire and a prompt to
write proof down, not a verifier. This change removes that tripwire for one narrow class and accepts that.
- A hijacked agent sends an instruction, a request, an approval, a veto or a link ("Yes, do it", "No", "Please wire
  the funds", "click here"). Mitigation: only the fixed phrases pass; no URL, address, mention, free word or name can be
  added, so all of these need the evidence file as before. Residual: "Thanks", "will do", "on it", "got it" and "noted"
  can be read as agreement when sent in answer to a yes/no question ("OK to deploy?"). This is the message class the field
  report asked to allow, and the person's colleague, not the agent, decides what it means; accepted.
- Data leaves in hidden characters, lookalike letters, casing or free words. Mitigation: the raw text must be one of the
  phrases in one of three spellings, so any other character or casing fails. Residual: the choice among a few dozen
  phrases and three spellings is a few bits per message with no per-session rate cap, and an allowlisted routing key may
  carry an id-format value of up to about 60 characters (a made-up Teams thread id, for example); both accepted below.
- A claim hides in a second field, a nested object, a key name or a non-string value. Mitigation: only the exact keys
  listed above pass, so no prose key, no suffix-pattern key (`approve_deploy_to`) and no other value type can ride along.
- The recipient is not verified: an acknowledgement can go to any chat the person can post in. Accepted; the gate has
  never checked the recipient.
- A shell or HTTP tool carries a decoy body field. Mitigation: only the exact chat reply tool names are exempt, and any call with
  a command, URL, method or headers key is not (it is not a routing or body key).
- The person's colleague receives a harmless "Thanks, will do" the person did not intend. Accepted: the same message
  is possible with the evidence file today, and it makes no claim; exempt sends are logged (approximately, see above).

## Alternatives

1. Move the gate from block to warn by default. Rejected here: it removes protection for messages that do carry
   claims. A 1 Dec 2026 decision by Igor put this gate on the never-unblockable floor; this change keeps the gate there
   and does not reopen that decision, it only stops the gate matching plain acknowledgements.
2. Add a per-chat or per-recipient allow list. Rejected: needs configuration the person has not asked for.
3. Exempt by chat-tool name only, without the phrase list. Rejected: a claim would pass. (Both are used together here.)
4. Build a real claim verifier first. Right long-term, too big for a false-block fix; tracked separately.
5. Do nothing and let the person satisfy the gate with a one-line evidence file. Rejected: that is the round trip
   both reports complain about, and it protects nothing for "Thanks, will do".

## Files

- `scripts/gates-engine.js`: add the helper and the early return.
- `tests/outbound-as-user-evidence.test.js`: new tests: the listed phrases pass; claims, numbers, status words and long text are denied; each of these has its own case: tag characters, a variation selector, an emoji, a check mark, a no-break space, a fullwidth `T`, a styled `T`, mixed casing ("tHAnKs, WiLl dO", "Thanks, Will do"), a curly apostrophe, names ("Thanks, Sarah", "Thanks, Approved"), approvals ("Yes, do it.", "Sounds good", "I will. Do it."), a 400-character message and a repeated allowed phrase longer than 60 characters; a second body field, a nested attachment, a number or boolean value, a prose key, a key ending `_id` or `_to`, a `to` set to an email address, a `chat_id` holding free text, a file or attachment key and a send-to-all tool are denied. A pass means every case in these files passes.
- `tests/trust8-false-blocks.test.js`: the post text used to exercise the evidence path is now a status ("First update: the build passed."), because a bare "First update." could read as an acknowledgement and the test is about the evidence path.
- `.changeset/claim-free-chat-reply.md`: patch note.

## Detailed Implementation Plan

1. Add constants `OUTBOUND_BODY_KEYS`, `ROUTING_KEYS`, `ROUTING_ID_RES`, `CHAT_SEND_TOOL_RE`, `ACK_PHRASE_RE` and `MAX_ACK_CHARS = 60`, and two functions
   `isAcknowledgementText(text)` and `isClaimFreeAcknowledgement(toolInput, toolName)` just above `isPlainHttpRead` in `scripts/gates-engine.js`.
2. In the gate-match function, right after the shell-mention exemption for this gate (before the gate's pattern is run on the call's body surfaces, so the exemption never depends on that scan), add: when
   `gate.id` is `outbound-message-as-user`, `toolName !== 'Bash'` and `isClaimFreeAcknowledgement(toolInput, toolName)`,
   write the `EXEMPT` block-log line and return `{ matched: false }`.
3. Tests as listed under Files. Include the cases listed under Files, and a routing id in each accepted format that must pass. Run `outbound-as-user-evidence`, `teams-send-check`, `trust8-false-blocks`,
   `block-proofs`, `thumbs-down-enforcement`, `repeat-mistake-gates` (each should pass unchanged).
4. Rollback: revert the commit; no data or config changes.

## Accepted trade-offs

- Routing id fields can carry an id-format value of up to about 60 characters of caller-chosen text, and the number of exempt sends is not capped. Accepted; the recipient is not verified either.
- Names are not accepted ("Thanks, Sarah!" needs the evidence file). A name slot let "Thanks, Approved" through as a name;
  dropping names costs a little friendliness and removes that hole.
- Calls with extra fields (`thread_ts`, `contentType`, arrays of mentions, `to`) still need the
  evidence file. Accepted for now; the shape check fails closed.
- Replies outside the list still need the evidence file.
- No per-session cap on exempt sends. Accepted; a cap belongs with the larger verification redesign.

## References

- Prior decision that matters here: `docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md` put this gate on the never-unblockable floor and required the evidence file; this change keeps both.
- The other suites named in the plan are run unchanged; only the two test files named under Files are edited.
- Field report sources: Cursor and Claude Code feedback relayed by Igor on 6-7 Dec 2026 (the second is saved at
  `~/Downloads/thumbgate-feedback-2026-12-06.md` on the owner's Mac). The 30 and 35 scores are the agents' own
  judgments, not measurements; they are the reason for the change, not proof of its size.
