# Claim-free chat replies need no evidence file (`outbound-message-as-user`)

Status: draft 3 (allowlist). Author: Claude (the Elephant: the author with full context; reviewers are fresh "Goldfish" sessions), 2026-12-07. Terms: the "person" is the human whose Teams or Slack account the agent posts from; "Igor" is the project owner. Area: gate logic (`scripts/gates-engine.js`).

## Problem

ThumbGate has a gate, `outbound-message-as-user`, for a chat message posted in a person's own name (a Teams or Slack
message sent from their account). Since 1 Dec 2026 it refuses such a send until the person's agent has written the
claims in the message down in a file and registered that file with `thumbgate satisfy --gate outbound_send_evidence`
(see `docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md`). The gate sits on the never-unblockable floor: the set of gate ids (`UNCONDITIONAL_HARD_FLOOR_GATE_IDS` and the default hard-block list in `scripts/gates-engine.js`) that `thumbgate unblock` and the warn-by-default posture cannot turn into a warning. The floor is about what happens when the gate matches a call. This change narrows what the gate matches; a call that does not match is simply not a send needing proof, the same as the existing `matched: false` for a shell command that only mentions a chat endpoint. The gate itself stays on the floor.

Two field reports on 6-7 Dec 2026 hit it from opposite sides:
- Cursor (rated ThumbGate 30/100): the hook "blocks work you already asked for, including Teams replies". A plain
  reply such as "Thanks, will do" has no claim in it, yet the gate refuses it until an evidence file exists. I
  reproduced this: `mcp_server_name: teams, tool_name: reply_to_message, text: "Thanks, will do"` is denied.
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

In `scripts/gates-engine.js`, in the function that decides whether a declarative gate matches a call (the place where
`outbound-message-as-user` already returns `matched: false` for a shell command that only mentions a chat endpoint),
add one more early return for this gate: when the tool is not `Bash` and the message body is a claim-free
acknowledgement, the gate does not match.

A call is an acknowledgement when all hold:
1. the tool is not `Bash`, and at least one of the keys `text`, `content`, `message`, `body`, `markdown`, `html` is
   present as a string or object (otherwise the tool shape is unknown and the gate applies as before);
2. every string anywhere in the call (nested objects and arrays up to depth 4 and 40 strings: attachments, blocks,
   subject, a second body key) is joined; fields whose key is a routing field (`id`, `ids`, `chat`, `channel`,
   `thread`, `recipient`, `to`, `user`, `team`, `workspace`, or a camelCase `...Id`) are skipped because chat and
   message ids carry digits; going past the depth or count cap means "not an acknowledgement";
3. the joined text, trimmed, is not empty, is at most 140 characters, and has no digit (any script), `%`, `@`, `#`,
   `/`, `\`, `:` or `http`;
4. every word is on a fixed allowlist of acknowledgement words (thanks, thank, you, ok, okay, sure, yes, noted, got,
   it, sounds, good, great, will, do, on, I, let, me, know, take, a, look, check, into, get, back, to, follow, up,
   later, today, tomorrow, soon, please, hi, hello, no, problem, much, so, again, team, everyone, sorry, welcome, ...;
   the full list is `ACK_WORDS` in the code), apostrophes ignored, case insensitive; the only other token allowed is
   one capitalised name directly after a greeting or thanks ("Thanks, Sarah!").

This is an allowlist on purpose. An earlier draft used a deny-list of claim words; both reviewers found that a status
in words nobody listed ("The build is green and production is healthy.", "Production is live.") passed. With an
allowlist an unrecognised word means the evidence file is required, so a claim cannot slip through in unlisted words.
The cost is that some harmless replies ("Sounds great, see you at the standup") still need the one-line evidence file;
the person or agent writes it as before.

If the check cannot decide, the gate applies as before. Other tool names that run shell commands reach the gate through
the shell-command path, because the gate's pattern matches shell text, not a body key; only tools that carry a chat body
get this exemption.

## Alternatives

1. Move the gate from block to warn by default. Rejected here: it removes protection for messages that do carry
   claims, and a 1 Dec decision (Igor) put this gate on the never-unblockable floor.
2. Add a per-chat or per-recipient allow list. Rejected: needs configuration the person has not asked for.
3. Build a real claim verifier first. Right long-term, too big for a false-block fix; tracked separately.
4. Do nothing and let the person satisfy the gate with a one-line evidence file. Rejected: that is the round trip
   both reports complain about, and it protects nothing for "Thanks, will do".

## Files

- `scripts/gates-engine.js`: add the helper and the early return.
- `tests/outbound-as-user-evidence.test.js`: new test: acknowledgements pass; claims, numbers, status words and long
  text are still denied.
- `tests/trust8-false-blocks.test.js`: the post text used to exercise the evidence path now carries a claim.
- `.changeset/claim-free-chat-reply.md`: patch note.

## Detailed Implementation Plan

1. Add constants `OUTBOUND_BODY_KEYS`, `ACK_WORDS`, `NAME_LEADS`, `ROUTING_KEY_RE` and `MAX_ACK_CHARS = 140`, and three functions
   `isAcknowledgementText(text)`, `collectCallStrings(value, out)` and `isClaimFreeAcknowledgement(toolInput)` just above `isPlainHttpRead` in `scripts/gates-engine.js`.
2. In the gate-match function, right after the shell-mention exemption for this gate (the order does not matter for correctness; it keeps the two exemptions for this one gate side by side), add: when `gate.id` is
   `outbound-message-as-user`, `toolName !== 'Bash'` and `isClaimFreeAcknowledgement(toolInput)`, return
   `{ matched: false }`.
3. Tests as listed under Files. Include cases for a second body key holding a claim, a claim in an attachment or block, a non-ASCII digit, and a routing id with digits that must not count. Run `outbound-as-user-evidence`, `teams-send-check`, `trust8-false-blocks`,
   `block-proofs`, `thumbs-down-enforcement`, `repeat-mistake-gates`.
4. Rollback: revert the commit; no data or config changes.

## Accepted trade-offs

- A one-word status after a greeting ("Thanks, Verified") passes as a name. Accepted: it needs a hijacked agent to
  shape a sentence around a single capitalised word, and the gate never verified the claim's truth anyway.
- Replies outside the allowlist still need the evidence file.
- The test files other than the two named under Files are run to confirm they are unchanged; they are not edited.
- Monitoring: the exemption is not logged. A pass here leaves no trace in the block log, as for the existing
  `matched: false` returns. If false passes are reported, add a log line then.
- Field report sources: Cursor and Claude Code feedback relayed by Igor on 6-7 Dec 2026 (the second is saved at
  `~/Downloads/thumbgate-feedback-2026-12-06.md` on the owner's Mac). The 30 and 35 scores are the agents' own
  judgments, not measurements; they are the reason for the change, not proof of its size.
