# Outbound thumbs and the agent satisfy path

Date: 2026-12-09. Status: the satisfy half shipped in #5993; the anchor half (this revision) is PR #5992; the raw-URL half is PR #5994.

## Glossary

- Project key: an id derived from a working folder (git remote or path) by `project-identity.resolveLocalProject`; satisfy records live under it in `gate-state.json`. Two processes started in different folders have different keys, which is fault 2.
- Session folder: the folder of the agent session that the hook runs in (`CLAUDE_PROJECT_DIR`); the MCP server may have been launched elsewhere.
- Transcript items: the session's transcript lines after removing ThumbGate's own tools; `incidentFrom` builds the incident from those after the last user message, so with no tool call after it there is no incident and a send thumb is stored as `none`.
- Learned hold: a block that a thumbs-down built (not the refusal's last line).
- Gate: a rule in `config/gates/default.json` that refuses a tool call before it runs. `unless` names a condition that lifts it.
- Condition and proof: `npx thumbgate satisfy --gate <condition> --evidence <file>` records that the condition holds for 5 minutes (TTL) under a project key. The gate then lets the call through.
- Action key: what a thumbs-down counts under (a command's first words, or a tool target). Three thumbs-down under one key become a block; fewer are advice only.
- Hold: the machine-readable last line of a refusal (`thumbgate-hold:` JSON, `scripts/hold-record.js`); `agentCanClear` and `clearWith` say whether and how an agent can proceed.
- Raw URL: a bare `https://...` in an outgoing message; the send gate wants a label (`[label](url)`) so the recipient sees words, not a link dump.
- Transcript item: one line of the session transcript file (a message or a tool call), looked up by session id at capture time.
- Field report: Igor's report of 2026-12-09 (Claude Enterprise), relayed in the project chat.

## Goals and non-goals

Goals: a thumb about a send lands on the send (when that send is a `gh` command; a chat or MCP post anchors but has no command, so such a thumb stays advice only until a tool-name key exists, which is a follow-up); a refusal an agent can resolve says how; the tool and the hook agree on the folder. Non-goals: loosening any human-granted gate, re-keying existing learned checks, the done-report gate (separate design).

## Problem

A field report from Igor's Claude Enterprise sessions found three faults that make the send gates feel arbitrary.

1. A thumbs-down such as "never post bot slop" was filed under the last tool call, usually a read command (`git status`, a `curl` GET). Three of those became a block on the read, and the post that caused the complaint stayed unguarded.
2. The MCP tool `satisfy_gate` saved its proof under the MCP server's own working folder, while the PreToolUse hook looked under the session folder. The tool answered `satisfied: true` and the next send was still refused as "not currently satisfied".
3. The refusal text for `outbound-message-as-user` ended with "ask the person to run it themselves", although that gate lists `unless: outbound_send_evidence` and an agent can satisfy it with a saved proof file.

## Plan

1. Outbound anchor (feedback capture). When the feedback text is about a send (words such as post, message, comment, email, reply), (superseded in detail by the Exact specification and the Revision section, which are authoritative) the event is filed under the latest outbound call found in the transcript (a chat or PR post tool, a mail send, or a `gh` write). With none within 40 transcript items, the event is stored with `outboundAnchor: none` and the reply says it is advice only. A send thumb with no outbound call has no action key (`outboundAnchor: none` returns null from `actionKeyOf`). Thumbs that are not about a send keep the key they had, including on reads, so checks already built are not loosened. `isAboutSend` ignores nouns for things in code (commit message, code comment, error message).
2. One state folder. `satisfy_gate` takes its working folder from the explicit `cwd` argument, else `feedback-paths.sessionWorkingDir()` (CLAUDE_PROJECT_DIR when it exists, else the active project state). It returns `savedFor: {projectKey, cwd, stateFile}`. The refusal reasoning appends "Looked in <file> for project <key>" and, when a satisfy of the same condition is saved under a different key within the 5 minute TTL, names that key and says to rerun from this folder.
3. Agent path first. `approveHint(gate)` returns a `Satisfy:` line first only for conditions in an explicit allowlist, `AGENT_SATISFIABLE = {outbound_send_evidence, pr_threads_checked}`, which an agent can prove with a fact. Human-granted conditions (`pr_create_allowed`, `pr_merge_allowed`, `egress_approved`, `skill_verified`, break-glass) keep their existing hint and never get an agent satisfy line; a test pins this. The never-unblockable check still decides the "no override" text for gates without an allowlisted condition. `thumbgate unblock` cannot lift `outbound-message-as-user`, so that line states it (text only; unblock itself is unchanged). `hold-record` parses the line and sets `agentCanClear` true with the satisfy command as `clearWith`. Gates without `unless` keep today's text.
4. Raw URL check (own PR, same file `scripts/send-gate.js`). Problem: the report found the raw-URL refusal fired on `<a href>label</a>`, which renders as a labelled link on HTML surfaces. An HTML anchor with a visible label counts as a labelled link; an empty or URL-only label does not.

## Alternatives

- Keep the key from the last tool call and only add a note: rejected, the block would still land on a read.
- Make the hook read the MCP server's folder: rejected, the hook knows the session folder and the server does not.
- Remove "ask the person" everywhere: rejected, gates with no `unless` truly have no agent path.
- Ask the model to classify the thumb: rejected, a keyword rule on the feedback text plus transcript lookup is deterministic and testable.

## Files

- `scripts/gates-engine.js` (satisfyLocation, reasoning note, approveHint order)
- `scripts/send-gate.js` (isOutboundCall, isAboutSend, findRawUrl anchors)
- `scripts/hold-record.js`, `scripts/feedback-loop.js`, `scripts/feedback-paths.js`, `scripts/lesson-to-check.js`, `scripts/read-only-calls.js`, `scripts/transcript-incident.js`, `adapters/mcp/server-stdio.js`
- Tests: `tests/outbound-thumb-anchor.test.js`, `tests/satisfy-agent-path.test.js`, `tests/raw-url-anchor.test.js`

## Detailed Implementation Plan

1. `send-gate.js` exports `isAboutSend`, `isOutboundCall` and `sendPartOf`; their exact rules are in Exact specification (authoritative; the earlier summary of this step is superseded).
2. `transcript-incident.js` `latestOutbound(items)` scans back 40 items with `isOutboundCall` and `incidentFrom` exposes `outboundAction`.
3. `feedback-loop.js` on a negative signal whose text passes `isAboutSend`: if the acted-on call is not outbound, use `incident.outboundAction` or null; record `outboundAnchor` attached or none. `repeatEnforcementFor` returns advice-only text for `none` and for a read-only down.
4. `lesson-to-check.js` `actionKeyOf` returns null when `down.outboundAnchor === 'none'`; `isReadOnlyDown` only picks the reply wording.
5. `gates-engine.js` adds `satisfyLocation` and `satisfyLocationNote`, reorders `approveHint`. `hold-record.js` parses the Satisfy line.
6. `server-stdio.js` `satisfy_gate` uses the session folder default (only an explicit `cwd` goes through `resolveWorkspaceCwd`) and returns `savedFor`. Evidence paths in the hint are absolute, so the default folder change does not change which file is hashed.
7. Verify with the three new test files plus `tests/deny-approve-hint.test.js`, `tests/thumbs-down-enforcement.test.js` and the package-boundary tests.

## Exact specification

Phasing (each phase builds and tests alone): PR A, anchor (`send-gate.js`, `transcript-incident.js`, `lesson-to-check.js`, `feedback-loop.js`, `read-only-calls.js`); PR B, satisfy (`gates-engine.js`, `hold-record.js`, `feedback-paths.js`, `server-stdio.js`); PR C, raw URL (`send-gate.js`). They touch different functions and merge in any order.

`isAboutSend(text)`: remove, case-insensitively, the phrases `(commit|code|error|log|warning|status|exception|flash|toast|inline)\s+(message|messages|comment|comments)`; also remove `comment(ed|ing) out`, `post-install|merge|commit|build|request|processing`, and `post request|endpoint|body`; then true when the remainder matches `/\b(?:post(?:s|ed|ing)?|messages?|comments?|slop|repl(?:y|ies|ied)|e-?mails?|dms?|bubbles?|sent|send(?:ing)?)\b/i`. So "I don't like this comment" counts as about a send; "remove that code comment" does not.

`isOutboundCall(toolName, toolInput)` (authoritative; supersedes any earlier wording): false for a Bash call that `isReadOnlyCall` already classifies as a read. Otherwise true when (a) `classifyTool` returns `post` or `edit` (the chat and PR post and edit tools listed in `scripts/send-gate.js`); or (b) the lower-cased tool name contains `mail`, its last name segment is send, reply or forward (split on `_ . -`) and it does not contain `draft`; or (c) some part of `toolInput.command` is a send. The command is split into parts on `&&`, `||`, `;`, `|` and newlines. Each part is judged alone. In a part, quoted text is removed first (so `git commit -m 'document gh pr comment usage'` is not a send), unless the part runs a shell string or substitution (`bash|sh|zsh -c`, `eval`, `$(...)`, backticks), which is read as written. A part with `--method GET` or `-X GET` is a read. A part is a send when it matches `gh [-R repo] pr comment|review|create|edit` or `gh [-R repo] issue comment|create|edit`, or `gh api` with `-X|--method POST|PATCH|PUT`, `-f`, `-F`, `--field`, `--raw-field` or `--input`, or `gh api graphql` containing the word `mutation` (a mutation posts or votes; a graphql query is a read). Known limit: a heredoc with a stray apostrophe can hide a later quoted `gh` call, and webhook posts through `curl -X POST` are not sends.

Anchor lookup: `latestOutbound(usable)` walks the transcript items (messages and tool calls, after removing ThumbGate's own tools) from the newest backwards, the newest 40 inclusive, and returns the first item for which `isOutboundCall(item.tool, item.input)` is true, as the same `{tool, command, input}` action shape the incident already uses; else null. It is exposed as `incident.outboundAction`.

Stored fields on the feedback event: `outboundAnchor` is `'attached'` (the event's `lastAction` is the outbound action, and its action key is derived from that action as for any other call) or `'none'` (no `lastAction`; `actionKeyOf` returns null; the reply says "This lesson is advice only: it is about something you sent, but no post, message, comment or email was close by to attach it to, so it blocks nothing."). The field is absent for thumbs not about a send.

`satisfyLocation(conditionId, options, toolInput)` returns `{stateFile, projectKey, projectName, cwd, elsewhere}`. It computes the project key the same way the gate does (`gateExecution`), reads `satisfiedByProject` from the same `gate-state.json`, and lists every other key that holds an unexpired (under 5 minutes) entry for the same condition as `elsewhere: [{projectKey, ageSeconds}]`.

Refusal strings (tests match on them): after "Bypassable via satisfy_gate("<condition>") — not currently satisfied." append " Looked in <stateFile> for project <key> (<cwd>)." and, when `elsewhere` is not empty, " A satisfy of it was saved under a different project: <key> (<n>s ago). It was run from another folder; run it again from this session's folder (<cwd>)." The hint for an allowlisted condition is: "Satisfy: save the proof to a file, run npx thumbgate satisfy --gate <condition> --evidence <absolute path of the proof file> (or the satisfy_gate tool), then resend within 5 minutes. `thumbgate unblock` cannot lift this gate." `hold-record.holdFromDeny` matches `^Satisfy:.*?(npx thumbgate satisfy --gate \S+ --evidence <[^>]+>)` on the hint line; a match sets `agentCanClear` true and `clearWith` to the captured command, and `safeNextStep` to "Save the proof to a file, satisfy the gate with that file as evidence, and resend within 5 minutes. Do not ask the person: an agent can do all three." The hint is built only by `approveHint` from the allowlist, never from message text. Gates not on the allowlist keep the existing "Approve: npx thumbgate unblock" or "No override" text; `isNeverUnblockable(id)` and `unblock.refusalFor(id)` in `scripts/gates-engine.js` and `scripts/unblock.js` still decide that.

Raw URL: in `findRawUrl`, before the bare-URL match, replace each `<a ... href="http(s)://..." ...>label</a>` (single or double quotes, any attribute order) with a space when the label, trimmed, is non-empty and does not itself start with `http://` or `https://`; otherwise leave the anchor text in place so its URL is still found. Nested tags inside a label are not parsed: a label containing `<` ends the match and the URL stays raw.

Test plan (cases): `tests/outbound-thumb-anchor.test.js`: send thumb after a read attaches to the earlier post; no outbound call gives `none`, advice-only text and null key; non-send thumb on `cat` keeps its key; commit message, code comment and error message are not about a send; `gh api graphql` is not outbound while `gh api -X POST` is; a thumb about a post does not block `git status`. `tests/satisfy-agent-path.test.js`: the allowlisted gate leads with Satisfy and parses to `agentCanClear` with the command; `gh-pr-create-restricted`, `gh-pr-merge-restricted` and `deny-network-egress` never get a satisfy command; a satisfy saved under another key is named with its age; no note when the keys match; the MCP default folder is the session folder. `tests/raw-url-anchor.test.js`: labelled anchor passes; empty and URL-only labels stay raw; a bare URL beside an anchor is caught; markdown and Slack forms unchanged. Package-boundary: `tests/package-boundary.test.js`.

## Risks and unproven goals

- Unproven: that the keyword list in `isAboutSend` catches every phrasing. A miss falls back to today's behaviour, so it is not worse than before.
- Unproven on a real install: the hook and MCP server see the same CLAUDE_PROJECT_DIR. When it is unset both fall back to the active project state, and the refusal prints both keys when they differ.
- No gate mechanism is loosened (the practical friction of self-satisfying the two allowlisted conditions drops, because the hint now leads with it): the satisfy condition and its evidence check are unchanged. The anchor change keeps every existing action key except for send thumbs with no send, which counted nowhere useful. The raw-URL change does accept a labelled anchor, a deliberate and tested narrowing of one refusal (PR 5994); a label of any wording passes, as it does for `[label](url)`.
- False positives: `isAboutSend` can still match a feedback sentence that mentions a post. It then anchors to the latest outbound call within 40 transcript items, which may be older than the complaint. Rollback: there is no feature flag; revert the PR. Already stored events are untouched.
- `sessionWorkingDir()` falls back to the active project state, which can be stale; the refusal prints both project keys when they differ so a mismatch is visible. A stricter freshness bound is a follow-up.

## Accepted trade-offs

- A thumbs-down about a send with no outbound call within 40 transcript items is advice only for now, and the person is told so.
- The satisfy proof file is checked for existence and hash, not content (unchanged); binding it to the outgoing text is a follow-up.
- The refusal prints the state file path and project key; the path is local to the user's own machine.
- A send thumb with no outbound call drops its old key rather than keeping it: the old key (for example `npm test`) is the wrong action, and keeping it recreates the original bug. The person is told it is advice only. Mitigation for false matches: `isAboutSend` ignores code nouns and common non-send phrases, and a call that changes something outside the chat keeps its own key.
- The 40-item window has no turn bound; a bound by turns since the last user message is a follow-up.
- `pr_threads_checked` and `outbound_send_evidence` are agent-asserted facts, not human-granted. Their satisfy path already existed in the gate message; this change only makes it the first line. Binding evidence to content and a freshness bound on the folder fallback are follow-ups.
- The satisfy line is derived from the hint text that `approveHint` builds from the allowlist, not from message text; learned thumbs-down holds have no `unless` and never get it.
- Existing blocks already learned on reads stay; re-keying them is a separate, measured change.


## Revision for the anchor PR

The satisfy half shipped in #5993. Code review of the anchor half (`scripts/send-gate.js`, `scripts/lesson-to-check.js`, `scripts/feedback-loop.js`, `scripts/transcript-incident.js`, `scripts/read-only-calls.js`) found gaps, now part of the specification above and below. Terms: an event, row or down is one stored feedback record; `lastAction` is the tool call the record is about, with `tool`, `command` and `input`; `failedCommand` is the shell command string stored beside it (`proof-scorecard.recordedCommand` prefers it over `lastAction.command`); `lesson-to-check.commandOf(row)` returns the command a row counts under and `actionKeyOf(row)` turns it, or a tool target, into the key counted toward three.

1. Outbound detection is the `isOutboundCall` rule in Exact specification above, which is authoritative. A chained send is keyed on its send part: `send-gate.sendPartOf(command)` returns the part that sends (for `cd repo && git status && gh pr comment 5`, the `gh pr comment 5` part) and that part is stored as `failedCommand`, so the key is `gh pr comment`, not `cd` or `git status`. Backslash-newline continuations are joined before splitting.
2. Re-anchoring rule in `feedback-loop.js`. When the feedback text passes `isAboutSend` and the call the record is about is not itself a send, the record is re-anchored to the latest send, unless that call changes something outside the chat: an Edit, Write, MultiEdit or NotebookEdit tool, or a command matching `git push|reset|clean|rebase|commit|tag`, `gh pr merge|close`, `gh release create`, `gh workflow run`, `docker push`, `vercel|railway|netlify deploy|up`, `rm -`, `npm publish`, `curl -X POST|PUT|PATCH|DELETE`, `terraform|kubectl|aws ... destroy|delete|rm`, or `DROP TABLE`, judged on the command with quoted text removed and never for a call `isReadOnlyCall` classifies as a read (so `rg "git push" docs` is a read, not risky). Such a call keeps its own key and no `outboundAnchor` is stored, so "never send force pushes without asking" stays on the push. Reads and unknown scripts give way to the latest send; if there is none, `outboundAnchor` is `none`.
3. A `none` row builds no block: `commandOf` returns null for it, so check creation and `repeatCount` both skip it, whatever command was stored. An `attached` row stores the send's own command as `failedCommand` (a chat or MCP post has no command, so none is stored and the row is advice only); a `none` row stores none. Rows with no `outboundAnchor` keep every field.
4. A read-named script (`get_*`, `*_status`, `list_*`) is a read only when its arguments hold no output option (`--report`, `--out`, `--output`, `-o`, `--write`, `--save`, `--fix`, `--file`, `--dest`, `--to`) and no `>` redirect (a plain `2>&1` or `> /dev/null` also turns it into not-a-read, a deliberate over-block). The list is a heuristic. `read-only-calls.isReadOnlyCommand` ORs `send-gate.isReadOnlyCall` and this rule; it only changes reply wording and other callers, because `actionKeyOf` keeps the key of a non-send thumb on a read.

Tests (all in `tests/outbound-thumb-anchor.test.js`): quoted command name; explicit GET; graphql mutation versus query; chained parts (`curl -X GET ... && gh pr comment`); `bash -c`, `$()` and `gh -R`; `--input` write; `none` row has no command; code nouns and `comment out`, `POST request` are not sends; a thumb on a force push that says "send" keeps its key; an output-option script is not a read; `rg 'gh pr comment'` is not a send.

Known limits: chat and MCP posts anchor but have no command, so a thumb on them stays advice only until a tool-name key exists (follow-up); the shell parsing is a regex, not a full parser (the repo's `actingSegments` reuse is a follow-up); there is no kill switch, rollback is a revert.

<!-- design-review
verdict: GO
doc_sha256: c1fb96cd8661b5457c88bff185a38b5d1cd04614399c5d4d00df74b196fd5d70
author_run: session_01XTbxEaXAPJCaSrhVXaiyJm
stamped_at: 2026-12-09T20:11:45Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-09-outbound-thumb-and-agent-satisfy/comprehension.md
report_sha256 comprehension: 806138e9092eb32933ade3affe74f197a8d67f13656793103f88cff15b1677b2
review adversarial: docs/designs/reviews/2026-12-09-outbound-thumb-and-agent-satisfy/adversarial.md
report_sha256 adversarial: a01fd60c7f775661a63e0ef3973b028797018cec0f74a3828f5a5aa2a219b394
review readiness: docs/designs/reviews/2026-12-09-outbound-thumb-and-agent-satisfy/readiness.md
report_sha256 readiness: 963a32efece94a356442ec8debcd009bdda79575f535266cc20d70d6400f9826
-->
