# Claim-free chat replies need no evidence file (`outbound-message-as-user`)

Status: draft 1. Author: Claude (the Elephant), 2026-12-07. Area: gate logic (`scripts/gates-engine.js`).

## Problem

ThumbGate has a gate, `outbound-message-as-user`, for a chat message posted in a person's own name (a Teams or Slack
message sent from their account). Since 1 Dec 2026 it refuses such a send until the person's agent has written the
claims in the message down in a file and registered that file with `thumbgate satisfy --gate outbound_send_evidence`
(see `docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md`). The gate sits on the never-unblockable floor.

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
- Keep every message that carries a claim behind the evidence file, exactly as before.

Non-goals: verifying evidence against a source; changing the shell (`curl`) path; moving the gate off the
never-unblockable floor; any other gate.

## Plan

In `scripts/gates-engine.js`, in the function that decides whether a declarative gate matches a call (the place where
`outbound-message-as-user` already returns `matched: false` for a shell command that only mentions a chat endpoint),
add one more early return for this gate: when the tool is not `Bash` and the message body is a claim-free
acknowledgement, the gate does not match.

A body is a claim-free acknowledgement when all hold:
1. a string body is found in one of the keys `text`, `content`, `message`, `body`, `markdown`, `html` (first key
   present wins; an object value uses its `.content`);
2. after trimming it is not empty and is at most 280 characters;
3. it contains no digit, no `%`, and none of a fixed list of status or evidence words: verified, confirmed, checked,
   tested, deployed, shipped, merged, fixed, resolved, complete(d), done, passed, failed, sent, logged, approved,
   signed, paid, total, count, only, all, every, none, never, always, because, since, per, report, log, ticket,
   invoice, contract.

If no body is found (the tool puts the text somewhere else) the gate behaves as before, so an unknown tool shape is
still refused. The check is a deny-list of claim signals, not a claim detector: it can pass a claim in words not on
the list. That is accepted for this change: the message is short, and the gate was already unable to check the
truth of a claim (the second report).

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

1. Add constants `OUTBOUND_BODY_KEYS`, `FACTUAL_CLAIM_RE` (digit, `%`, or a whole-word match on the list above, case
   insensitive) and `MAX_ACK_CHARS = 280`, and two functions `outboundMessageBody(toolInput)` and
   `isClaimFreeAcknowledgement(toolInput)` just above `isPlainHttpRead` in `scripts/gates-engine.js`.
2. In the gate-match function, before the `deny-network-egress` branch, add: when `gate.id` is
   `outbound-message-as-user`, `toolName !== 'Bash'` and `isClaimFreeAcknowledgement(toolInput)`, return
   `{ matched: false }`.
3. Tests as listed under Files. Run `outbound-as-user-evidence`, `teams-send-check`, `trust8-false-blocks`,
   `block-proofs`, `thumbs-down-enforcement`, `repeat-mistake-gates`.
4. Rollback: revert the commit; no data or config changes.

## Accepted trade-offs

- A claim written without a digit or a listed word ("the migration ran fine yesterday") passes. The evidence file never
  verified the claim's truth in the first place; the gate was a prompt to write proof down.
