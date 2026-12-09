# Outbound thumbs and the agent satisfy path

Date: 2026-12-09. Status: proposed.

## Problem

A field report from Igor's Claude Enterprise sessions found three faults that make the send gates feel arbitrary.

1. A thumbs-down such as "never post bot slop" was filed under the last tool call, usually a read command (`git status`, a `curl` GET). Three of those became a block on the read, and the post that caused the complaint stayed unguarded.
2. The MCP tool `satisfy_gate` saved its proof under the MCP server's own working folder, while the PreToolUse hook looked under the session folder. The tool answered `satisfied: true` and the next send was still refused as "not currently satisfied".
3. The refusal text for `outbound-message-as-user` ended with "ask the person to run it themselves", although that gate lists `unless: outbound_send_evidence` and an agent can satisfy it with a saved proof file.

## Plan

1. Outbound anchor (feedback capture). When the feedback text is about a send (words such as post, message, comment, email, reply), the event is filed under the latest outbound call found in the transcript (a chat or PR post tool, a mail send, or a `gh` write). With none within 40 transcript items, the event is stored with `outboundAnchor: none` and the reply says it is advice only. A call that only reads (`isReadOnlyCommand`) never yields an action key, so it never counts toward three.
2. One state folder. `satisfy_gate` takes its working folder from the explicit `cwd` argument, else `feedback-paths.sessionWorkingDir()` (CLAUDE_PROJECT_DIR when it exists, else the active project state). It returns `savedFor: {projectKey, cwd, stateFile}`. The refusal reasoning appends "Looked in <file> for project <key>" and, when a satisfy of the same condition is saved under a different key within the 5 minute TTL, names that key and says to rerun from this folder.
3. Agent path first. `approveHint(gate)` returns a `Satisfy:` line first for any gate with `unless`. `thumbgate unblock` cannot lift such a gate, so that line states it. `hold-record` parses the line and sets `agentCanClear` true with the satisfy command as `clearWith`. Gates without `unless` keep today's text.
4. Raw URL check (small, same files). An HTML anchor with a visible label counts as a labelled link; an empty or URL-only label does not.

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

1. `send-gate.js` exports `isAboutSend(text)` and `isOutboundCall(toolName, toolInput)`. `isOutboundCall` is true for a tool `classifyTool` marks post or edit, a mail tool whose name has send, reply or forward without draft, and a Bash command that matches `gh pr|issue comment|review|create|edit` or `gh api` with a write method or `-f`/`-F`.
2. `transcript-incident.js` `latestOutbound(items)` scans back 40 items with `isOutboundCall` and `incidentFrom` exposes `outboundAction`.
3. `feedback-loop.js` on a negative signal whose text passes `isAboutSend`: if the acted-on call is not outbound, use `incident.outboundAction` or null; record `outboundAnchor` attached or none. `repeatEnforcementFor` returns advice-only text for `none` and for a read-only down.
4. `lesson-to-check.js` `actionKeyOf` returns null first when `isReadOnlyDown(down)`.
5. `gates-engine.js` adds `satisfyLocation` and `satisfyLocationNote`, reorders `approveHint`. `hold-record.js` parses the Satisfy line.
6. `server-stdio.js` `satisfy_gate` uses the session folder default and returns `savedFor`.
7. Verify with the three new test files plus `tests/deny-approve-hint.test.js`, `tests/thumbs-down-enforcement.test.js` and the package-boundary tests.

## Risks and unproven goals

- Unproven: that the keyword list in `isAboutSend` catches every phrasing. A miss falls back to today's behaviour, so it is not worse than before.
- Unproven on a real install: the hook and MCP server see the same CLAUDE_PROJECT_DIR. When it is unset both fall back to the active project state, and the refusal prints both keys when they differ.
- Not a security change: no gate is loosened. The only text change on a refusal is which steps lead.

## Accepted trade-offs

- A thumbs-down about a send with no outbound call within 40 transcript items is advice only for now, and the person is told so.
