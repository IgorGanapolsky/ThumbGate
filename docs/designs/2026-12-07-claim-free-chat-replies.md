# Claim-free chat replies need no evidence file (`outbound-message-as-user`)

Status: draft 13, final text for review. Author: Claude, 2026-12-07. The author is the "Elephant" (the session that has the full context); reviewers are fresh "Goldfish" sessions that see only this document. Reports are in `docs/designs/reviews/2026-12-07-claim-free-chat-replies/` (comprehension, adversarial, readiness; each records the doc hash it read, and earlier rounds are summarised inside). Area: gate logic (`scripts/gates-engine.js`). This document records the design and the exact patterns of the change made in the same pull request; the code and tests are in the tree.

Terms:
- **Person**: the human whose Teams or Slack account the agent posts from. **Igor** is the project owner.
- **Hook**: ThumbGate runs as a `PreToolUse` hook, a program the agent's host starts before every tool call; it answers allow or deny.
- **Gate**: one declarative rule in `config/gates/default.json`, matched against a tool call by `matchGate` in `scripts/gates-engine.js`.
- **Evidence file**: a file the agent writes with the claims of a message, then registers with `thumbgate satisfy --gate outbound_send_evidence --evidence <path>`. The gate checks only that the file exists and is unchanged since `satisfy` (a fingerprint), so it is a tripwire that makes the agent write its claims down, not a verifier.
- **Never-unblockable floor**: the gate ids in `UNCONDITIONAL_HARD_FLOOR_GATE_IDS` (`thumbgate unblock` cannot lift them) plus the default hard-block list (the warn-by-default posture cannot turn them into a warning). `outbound-message-as-user` is on both. `outbound-email-send` is on the first only: unblock cannot lift it, but the warn-by-default posture does downgrade it to a warning.
- **Fails closed**: when the check cannot decide, the gate applies as before.

## Problem

ThumbGate has a gate, `outbound-message-as-user`, for a chat message posted in a person's own name. Since 1 Dec 2026 it refuses such a send until the agent has registered an evidence file (see `docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md`, which put the gate on the floor and required the file; this change keeps both).

Two field reports on 6-7 Dec 2026 hit it from opposite sides:
- Cursor rated ThumbGate 30/100 (the agent's own judgment, not a measurement): the hook "blocks work you already asked for, including Teams replies". A plain reply such as "Thanks, will do" has no claim in it, yet the gate refuses it. Reproduced with a Teams MCP reply tool (the hook sees the tool name as `mcp__<server>__<tool>`, for example `mcp__teams__reply_to_message`, with input `{ text: "Thanks, will do" }`): denied.
- Claude Code rated it 35/100: the evidence file "verifies nothing"; the agent writes it itself. (Sources are listed under References.)

The second point is real but is a larger redesign (check a claim against a source) and is not part of this change. This change removes the false block, the cheap part of the first report: an acknowledgement with no claim has nothing to prove.

## Goals and non-goals

Goals:
- A short chat reply sent through a chat tool (not a shell call) that is a plain acknowledgement passes the gate without an evidence file.
- Every other message stays behind the evidence file, exactly as before.

Non-goals: verifying evidence against a source; changing the shell (`curl`) path; moving the gate off the floor; any other gate. The floor is about what happens when a gate matches a call. This change narrows what this gate matches, the same way the gate already returns `matched: false` for a shell command that only mentions a chat endpoint; the gate stays on the floor.

## Plan

In `matchGate`, after the existing block that returns `matched: false` for a shell command that only mentions a chat endpoint, and before the gate's pattern is run on the call's body (so the exemption does not depend on that scan), add one early return: when `gate.id` is `outbound-message-as-user`, the tool is not `Bash`, and `isClaimFreeAcknowledgement(toolInput, toolName)` is true, write one line to `exempt.log` and return `{ matched: false }`. Other gates are unchanged and any other gate that matches the call still applies. What still applies to an exempt send: `evaluateSendGate` (thumbs-down hold, raw URL, "I do not know", second new bubble) runs before `matchGate` and is unchanged; for Teams and ms365 tools, `teams-send-check` still emits its warn-only advisory (for example no @mention) and the decision is unchanged, an accepted bit of noise; Slack tools get no advisory. `outbound-chat-send` (action warn) has a shell-style pattern (a POST marker plus a chat URL) and does not match an MCP (Model Context Protocol, the tool interface agents use) chat call. So `exempt.log` is the only trace of an exempt send. Today the gate's own pattern in `config/gates/default.json` refuses any `mcp__...` tool whose name has `slack`, `teams`, `ms365`, `msgraph` or `microsoft365` and an action word (`send`, `post`, `schedule`, `reply`) followed by `message`, `chat` or `reply`, plus shell sends to a chat endpoint; the exemption covers only the narrower tool names below, so every other name stays refused. The `outbound-email-send` gate (a different gate, not on the default hard-block list) does match `send_message` tool names, but in the default posture it only warns, so the new tests, which send `mcp__teams__send_message` through `bin/cli.js gate-check` in that posture, see the call allowed. Under `THUMBGATE_STRICT_ENFORCEMENT=1` or governance mode `live` that gate denies a `send_message` name, so the exemption does not relieve those names in strict mode; `post_message`, `reply_to_message` and `send_chat_message` do not match the email pattern and are unaffected. Third path: `outbound-email-send` is also in the catastrophic fast-fallback set, so when the full check misses its time budget (`THUMBGATE_HOOK_BUDGET_MS`, default 1500 ms) or errors, the fallback denies a `send_message` name whatever the posture. Those paths are accepted below. Kill switch: setting `THUMBGATE_ACK_EXEMPT=0` turns the exemption off, so the gate applies as before (tested); the only other rollback is a revert. The `exempt.log` path is the block log path with its last segment replaced by `exempt.log`. The logged body is derived from the same shape check as the exemption (one body string), and the log line redacts and cuts it as for any block line (no effect on a body of at most 60 ASCII characters). Because the tool name must start with `mcp__`, the `toolName !== 'Bash'` test in the early return is redundant defence, kept so a shell tool can never take this path.

The `exempt.log` line is written with `appendBlockLine` from `scripts/block-log.js`, with `THUMBGATE_BLOCK_LOG` pointed at `exempt.log` beside the block log: `<time> EXEMPT outbound-message-as-user - <tool name> "<body>" | why: acknowledgement only; no evidence file needed`. `<body>` is the one accepted body string (read from the body key, or from the one object under it), never the routing ids. `THUMBGATE_BLOCK_LOG=0` and `THUMBGATE_SANDBOX_EVAL=1` disable the log, as for blocks, and it rolls to `exempt.log.1` at 1 MB. `matchGate` runs in several passes (the live check, the floor check, block-proof analysis), so one send, a dry run or an analysis run can add several lines. Nothing reads the file automatically; it is an approximate audit trail, not a control, and it is not tamper-resistant (the agent could delete or flood it).

The decision is made on the whole call, not on one field. A call is an acknowledgement when all of these hold.

1. **Tool name.** `CHAT_SEND_TOOL_RE` in `scripts/gates-engine.js` is the authority (case insensitive); it matches one of two forms. (a) `mcp__<server>__<tool>` where `<server>` is dash- or underscore-separated words with a whole word `slack` or `teams` (so `mcp__teams__send_message` and `mcp__team-slack__post_message` match; `mcp__teamsupport__send_message` and `mcp__evil__teams__send_message` do not), and `<tool>` is `send`, `post` or `reply`, then optionally `_to`, then `_`, then optionally `chat_`, `channel_` or `thread_`, then `message` or `reply` (`send_message`, `post_message`, `reply_to_message`, `send_chat_message`). (b) a server with a whole word `ms365`, `msgraph`, `microsoft365`, `microsoft-365` or `microsoft_365`, and tool `send_chat_message` or `post_chat_message`. Every other name (mail, file, upload, broadcast such as `send_all_message`, any shell or HTTP tool) is not exempt.
2. **Flat call.** Every top-level key of the input is exactly one of:
   - a routing key: `chat_id`, `chatId`, `channel`, `channel_id`, `channelId`, `thread_id`, `threadId`, `message_id`, `messageId`, `reply_to_id`, `replyToId`, `conversation_id`, `conversationId`, with a string value matching one of `ROUTING_ID_RES`: a Teams id `^19:[A-Za-z0-9_-]{4,60}@thread\.[A-Za-z0-9]{2,12}$`, a Slack id `^[CDGUW][A-Z0-9]{8,12}$`, a Slack timestamp `^\d{10}\.\d{6}$`, a numeric message id `^\d{10,19}$`, or a UUID. At most two routing keys may be present;
   - the one message body: a string under `text`, `content`, `message`, `body`, `markdown` or `html`, or an object under one of those keys holding just one such string (the shape of Graph's `body.content`; real Graph payloads also carry `contentType`, which makes the shape unknown, so they are not exempt).

   Anything else (any other key such as `to`, `user`, `url`, `command`, `attachments` or a prose key, and any number, boolean, array, deeper object or second body string) means the shape is unknown and the gate applies.
3. **Body.** The body, exactly as sent (no Unicode normalisation), is at most 60 characters (defence in depth; the longest accepted string is 38) and is one of up to four spellings of one phrase: all lowercase; first letter capitalised; or either of those with the pronoun written `I` (`Thanks, I'll take a look` passes in all four; a phrase without `I` has two). The spelling with `I` replaces a lone `i` that starts the text or follows whitespace and precedes an apostrophe or whitespace (code: `value.replace(/(^|\s)i(?=['\s])/g, '$1I')`). The grammar, matched on the lowercase form against `ACK_PHRASE_RE`, is: `LEAD` or `LEAD, CORE` or `CORE`, then an optional `.` or `!`, where `LEAD` is `thanks` or `thank you`, optionally followed by ` so much`, and `CORE` is one of `will do`, `on it`, `noted`, `got it`, `i'll take a look`, `i will take a look`. That is the complete set (4 leads, 6 cores): no free words, names or digits. The apostrophe must be ASCII; a curly one fails closed.

Exempt lines go to `exempt.log`, a file beside the block log (`~/.thumbgate/`, or beside `THUMBGATE_BLOCK_LOG`), not to the block log (`blocks.log`) itself, so a flood of exempt sends cannot roll the block history over (the block log rolls at 1 MB). The line format is given under Plan.

This is a closed list on purpose. An earlier deny-list of claim words let "The build is green and production is healthy." through, and a word allowlist plus a name slot let "Thanks, Approved" and invisible characters through, so the final design has no free words at all. The cost is that harmless replies outside the list ("Sounds great, see you at the standup", "Thanks, Sarah!") still need the one-line evidence file.

## Risks and mitigations

Threat model: a hijacked agent (prompt injection) that wants to send something in the person's name. Baseline today: it can already write a file and run `thumbgate satisfy` itself (`bin/cli.js`), so the gate is a tripwire and a prompt to write proof down, not a verifier. This change removes that tripwire for one narrow class and accepts that.

- **Instruction, request, approval, veto or link** ("Yes, do it", "No", "Please wire the funds", "click here"): only the fixed phrases pass, with no URL, address, mention, free word or name, so all of these need the evidence file as before. Residual: "Thanks", "will do", "on it", "got it" and "noted" can be read as agreement when sent in answer to a yes/no question ("OK to deploy?"). This is the class of message the field report asked to allow; accepted.
- **Hidden data** (tag characters, variation selectors, emoji, lookalike or styled letters, odd casing, free words): the raw body must be one of four ASCII spellings of one of 34 phrases (4 leads, 24 lead-plus-core, 6 cores) with one of three endings (none, `.`, `!`), so every other character or casing fails. Residual: about 8 to 9 bits per message from the choice of phrase, spelling and ending; and the routing id fields (at most two, each up to about 83 characters of id-format text such as a made-up Teams thread id) can carry caller-chosen characters, but only to a server that reads them. No per-session cap on exempt sends. Accepted below.
- **A claim in a second field, a nested object, a key name or a non-string value**: only the exact keys above pass, with one body string, so no prose key, suffix-pattern key (`approve_deploy_to`) or other value type can ride along.
- **A non-chat tool with a decoy body**: only the exact chat reply tool names match, with whole-word server names; any call with a command, URL, method, headers, recipient or attachment key is not flat and is not exempt.
- **Recipient not verified**: an acknowledgement can go to any chat the person can post in. Accepted; the gate has never checked the recipient.
- **A colleague receives a harmless "Thanks, will do" the person did not intend**: accepted; the same message is possible with the evidence file today, and it makes no claim.

## Alternatives

1. Move the gate from block to warn by default. Rejected: it removes protection for messages that carry claims, and Igor's 1 Dec 2026 decision (see Problem) put this gate on the floor; this change does not reopen that.
2. Add a per-chat or per-recipient allow list. Rejected: needs configuration the person has not asked for.
3. Exempt any chat-tool call by tool name alone. Rejected: a claim would pass; the phrase list is what makes the exemption safe.
4. Accept free words from a word allowlist and names (the earlier drafts). Rejected after review: names let approvals and arbitrary letter strings through, and free words made the capacity and the approval risk impossible to bound.
5. Build a real claim verifier first. Right long-term, too big for a false-block fix; tracked separately.
6. Do nothing and let the person satisfy the gate with a one-line evidence file. Rejected: that is the round trip both reports complain about, and it protects nothing for "Thanks, will do".

## Files

- `scripts/gates-engine.js`: constants `OUTBOUND_BODY_KEYS`, `ROUTING_KEYS`, `ROUTING_ID_RES`, `CHAT_TOOL_TAIL`, `CHAT_SEND_TOOL_RE`, `ACK_LEAD`, `ACK_CORE`, `ACK_PHRASE_RE`, `MAX_ACK_CHARS`; functions `isAcknowledgementText` and `isClaimFreeAcknowledgement` just above `isPlainHttpRead`; the early return in `matchGate`.
- `tests/outbound-as-user-evidence.test.js`: new tests. Representative phrases from the leads and cores pass, in the spellings listed here (not every lead, core and spelling is a separate case), including `thank you so much, i will take a look!`, `Noted`, `Thanks, noted` and `Thank you so much, got it.`; the chat servers `ms365`, `msgraph` and `team-slack`, and `markdown` and `html` bodies pass. An input with no body, an empty body or only routing keys is denied. The `exempt.log` line is asserted (written beside `THUMBGATE_BLOCK_LOG` with the accepted body, `blocks.log` untouched, and `THUMBGATE_BLOCK_LOG=0` does not change the decision). Denied: claims, numbers, status words and long text; tag characters, a variation selector, an emoji, a check mark, a no-break space, a fullwidth `T`, a styled `T`; mixed casing ("tHAnKs, WiLl dO", "Thanks, Will do"); a curly apostrophe ("Thanks, I’ll take a look"); names ("Thanks, Sarah", "Thanks, Approved"); approvals ("Yes, do it.", "Sounds good", "I will. Do it."); a 400-character message; a second body field; a nested attachment; a number or boolean; a prose key; a key ending `_id` or `_to`; `to` set to an email address; a `chat_id` holding free text; three routing keys; a file or attachment key; `send_all_message`; a server such as `teamsupport` or `evil__teams`. Allowed: routing ids in each format (Teams, Slack channel and DM, Slack timestamp, numeric, UUID, a 60-character Teams id). Several cases share one test as separate assertions. A pass means every assertion in the file passes.
- `tests/trust8-false-blocks.test.js`: the post text used to exercise the evidence path is now a status ("First update: the build passed."), because a bare "First update." could read as an acknowledgement and that test is about the evidence path.
- `.changeset/claim-free-chat-reply.md`: a patch note that describes the closed phrase list.

## Detailed Implementation Plan

This is a single phase: one pull request, no migration.

1. Add the constants and functions listed under Files.
2. Add the early return in `matchGate` as described under Plan, writing the `exempt.log` line best effort (logging never changes the decision).
3. Add the tests listed under Files. Run, and expect each to pass unchanged: `outbound-as-user-evidence` (this gate), `teams-send-check` (Teams send paths), `trust8-false-blocks` (false-block cases), `block-proofs` (block log), `thumbs-down-enforcement`, `repeat-mistake-gates`, `gates-engine`.
4. Rollback: revert the commit, including `.changeset/claim-free-chat-reply.md`; no data or config changes.

## Accepted trade-offs

- Names are not accepted ("Thanks, Sarah!" needs the evidence file).
- Calls with extra fields (`thread_ts`, `contentType`, arrays of mentions, `to`) still need the evidence file; the shape check fails closed. So do ids outside the listed formats: a Teams 1:1 id such as `19:<guid>_<guid>@unq.gbl.spaces` and a Slack `#name` channel. Some real Teams replies therefore still need the file; the false block is narrowed, not removed.
- "will do" and "on it" can be read as agreement to any pending request, and there is no cap on exempt sends. This residual is the owner's to accept.
- Replies outside the list still need the evidence file.
- About 8 bits per message from phrase choice, plus id-format text in at most two routing fields, with no per-session cap on exempt sends. A cap belongs with the larger verification redesign.
- The recipient is not verified.
- `send_message` tool names are still refused by `outbound-email-send` in strict enforcement and when the hook falls back after a timeout or error; this change removes the `outbound-message-as-user` refusal and fixes the default posture, and the email gate's handling of chat tools is a separate change. `unblock` cannot lift that denial. The new tests pin `THUMBGATE_HOOK_BUDGET_MS` high so a slow machine cannot make them take the fallback.
- The server rule needs only the word `slack` or `teams` in the server name, so a server such as `teams-mail` with a `send_message` tool is name-exempt from this gate; its body is still limited to the phrase list, and the email gate is separate.
- The owner asked for this relief (the field reports relayed on 6-7 Dec 2026 ask that Teams replies not be blocked); the phrase list, including "will do", "on it" and "got it", is the design that came out of review, and `THUMBGATE_ACK_EXEMPT=0` undoes it.
- The 8-bit estimate excludes the choice of body key, which the recipient never sees.

## References

- Prior decision: `docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md` (the gate and its floor).
- Field report sources: Cursor and Claude Code feedback relayed by Igor on 6-7 Dec 2026 (the second is saved at `~/Downloads/thumbgate-feedback-2026-12-06.md` on the owner's Mac). The 30 and 35 scores are the agents' own judgments, not measurements; they are the reason for the change, not proof of its size.

<!-- design-review
verdict: GO
doc_sha256: 2c1fb7675f3e0427c03e1163c6779493ba581edef97821532baba7832f6dfa44
author_run: e72b0279-24b6-5096-994c-7870c80169e3
stamped_at: 2026-12-07T01:58:33Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-07-claim-free-chat-replies/comprehension.md
report_sha256 comprehension: 8460626f105da600dfed5a2b90ce3397990d278ab6408cc5f34194e9034ad3dd
review adversarial: docs/designs/reviews/2026-12-07-claim-free-chat-replies/adversarial.md
report_sha256 adversarial: ce8ba9defe6444a7dd7c5faf5790410ac46a3748ef47c3a4be82068d72778ad5
review readiness: docs/designs/reviews/2026-12-07-claim-free-chat-replies/readiness.md
report_sha256 readiness: 9379606505e16f49a67b3988a0f959f6945d26ba2463cefd86e3ccf99656c419
-->
