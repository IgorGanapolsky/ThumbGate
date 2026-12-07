# Claim-free chat replies need no evidence file (`outbound-message-as-user`)

Status: draft 4 (chat-tool allowlist, hijack threat model). Author: Claude (the Elephant: the author with full context; reviewers are fresh "Goldfish" sessions), 2026-12-07. Terms: the "person" is the human whose Teams or Slack account the agent posts from; "Igor" is the project owner. Area: gate logic (`scripts/gates-engine.js`).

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
1. the tool name matches the gate's own chat-send pattern (`mcp__` + a name containing slack, teams, ms365, msgraph or
   microsoft365 + `__` + a name containing send, post or reply). A shell tool, an HTTP tool or any other tool is never
   exempt, so a decoy body field next to a command or URL cannot buy an exemption;
2. the call has none of the keys `command`, `cmd`, `script`, `code`, `args`, `argv`, `url`, `uri`, `endpoint`,
   `method`, `headers`, `header`, `path`, and at least one of `text`, `content`, `message`, `body`, `markdown`, `html`
   is present as a string or object (otherwise the shape is unknown and the gate applies as before);
3. every string anywhere in the call is joined (nested objects and arrays up to depth 4 and 40 strings: attachments,
   blocks, a second body key, a `reply_to` object). Key names must look like identifiers (letters, digits, underscore),
   otherwise the key is prose and the call is not an acknowledgement. A routing field (`id`, `ids`, `chat`, `channel`,
   `thread`, `recipient`, `to`, `user`, `team`, `workspace`, or a camelCase `...Id`) is skipped only when its value is a
   string of at most 64 characters (an id); an object or a long string under such a key is read. Going past the depth
   or count cap means "not an acknowledgement";
4. the joined text is normalised with NFKC (fullwidth and styled letters fold to plain letters) and zero-width and
   soft-hyphen characters are removed, so they cannot split or disguise a word; then it is not empty, at most 140
   characters, and has no digit (any script), `%`, `@`, `#`, `/`, `\`, `:` or `http`, so a link, an address, a mention
   and a number never pass;
5. every word is on a fixed allowlist of acknowledgement words (thanks, thank, you, ok, okay, sure, yes, noted, got,
   it, sounds, good, great, will, do, on, I, let, me, know, take, a, look, check, into, get, back, to, follow, up,
   later, today, tomorrow, soon, please, hi, hello, no, problem, much, so, again, team, everyone, sorry, welcome, ...;
   the full list is `ACK_WORDS` in the code), apostrophes ignored, case insensitive; the only other token allowed is
   one capitalised name directly after a greeting or thanks ("Thanks, Sarah!").

An exempt send writes one `EXEMPT` line (gate, tool, text) to the block log, so a later review can count and read
them. The exemption is checked before the gate's pattern runs (the order matters: it must not depend on the body being
scanned by `buildMatchSurfaces`).

This is an allowlist on purpose. An earlier draft used a deny-list of claim words; both reviewers found that a status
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
- A hijacked agent sends an instruction, a request, an authorisation or a link ("Yes, go ahead", "Please wire the
  funds", "click here"). Mitigation: the allowlist contains no such verbs, and no URL, address or mention passes, so
  these need the evidence file as before.
- Data leaves in letters-only encodings or in the words themselves. Mitigation: only allowlisted words, at most 140
  characters, so there is no free text to encode in.
- A claim hides in a second field, a nested object, a key name, a split word or a lookalike letter. Mitigation: all
  strings are joined and normalised, key names must be identifiers, and a routing field is skipped only when it is a
  short string.
- A shell or HTTP tool carries a decoy body field. Mitigation: only chat-send tool names are exempt, and any call with
  a command, URL, method or headers key is not.
- The person's colleague receives a harmless "Thanks, will do" the person did not intend. Accepted: the same message
  is possible with the evidence file today, and it makes no claim; every exempt send is in the block log.

## Alternatives

1. Move the gate from block to warn by default. Rejected here: it removes protection for messages that do carry
   claims. A 1 Dec 2026 decision by Igor put this gate on the never-unblockable floor; this change keeps the gate there
   and does not reopen that decision, it only stops the gate matching plain acknowledgements.
2. Add a per-chat or per-recipient allow list. Rejected: needs configuration the person has not asked for.
3. Exempt by an allowlist of chat-tool names only, without the word allowlist. Rejected: a claim would pass. (Both
   are used together here.)
4. Build a real claim verifier first. Right long-term, too big for a false-block fix; tracked separately.
5. Do nothing and let the person satisfy the gate with a one-line evidence file. Rejected: that is the round trip
   both reports complain about, and it protects nothing for "Thanks, will do".

## Files

- `scripts/gates-engine.js`: add the helper and the early return.
- `tests/outbound-as-user-evidence.test.js`: new test: acknowledgements pass; claims, numbers, status words and long
  text are still denied.
- `tests/trust8-false-blocks.test.js`: the post text used to exercise the evidence path is now a status ("First update: the build passed."), because a bare "First update." could read as an acknowledgement and the test is about the evidence path.
- `.changeset/claim-free-chat-reply.md`: patch note.

## Detailed Implementation Plan

1. Add constants `OUTBOUND_BODY_KEYS`, `ACK_WORDS`, `NAME_LEADS`, `ROUTING_KEY_RE`, `CHAT_SEND_TOOL_RE`, `SHELL_OR_HTTP_KEY_RE` and `MAX_ACK_CHARS = 140`, and three functions
   `isAcknowledgementText(text)`, `collectCallStrings(value, out)` and `isClaimFreeAcknowledgement(toolInput, toolName)` just above `isPlainHttpRead` in `scripts/gates-engine.js`.
2. In the gate-match function, right after the shell-mention exemption for this gate (before the gate's pattern is run on the call's body surfaces, so the exemption never depends on that scan), add: when
   `gate.id` is `outbound-message-as-user`, `toolName !== 'Bash'` and `isClaimFreeAcknowledgement(toolInput, toolName)`,
   write the `EXEMPT` block-log line and return `{ matched: false }`.
3. Tests as listed under Files. Include cases for a second body key holding a claim, a claim in an attachment or block, a non-ASCII digit, and a routing id with digits that must not count. Run `outbound-as-user-evidence`, `teams-send-check`, `trust8-false-blocks`,
   `block-proofs`, `thumbs-down-enforcement`, `repeat-mistake-gates`.
4. Rollback: revert the commit; no data or config changes.

## Accepted trade-offs

- A one-word status after a greeting ("Thanks, Verified") passes as a name. Accepted: it needs a hijacked agent to
  shape a sentence around a single capitalised word, and the gate never verified the claim's truth anyway.
- Replies outside the allowlist still need the evidence file.
- The other suites named in the plan are run unchanged; only the two test files named under Files are edited.
- Field report sources: Cursor and Claude Code feedback relayed by Igor on 6-7 Dec 2026 (the second is saved at
  `~/Downloads/thumbgate-feedback-2026-12-06.md` on the owner's Mac). The 30 and 35 scores are the agents' own
  judgments, not measurements; they are the reason for the change, not proof of its size.
