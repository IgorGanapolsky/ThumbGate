# Contact-guard advice and send record on the standalone hook

*   **Author:** Claude (Elephant)
*   **Status:** Implemented on this branch; this review is retrospective. `node --test tests/contact-guard.test.js` gives 42 pass, 0 fail; with the hook edit removed it gave 39 pass, 1 fail (first version of the test).
*   **Date:** 2026-12-24
*   **Brief:** [concepts_brief.md](reviews/2026-12-24-standalone-hook-contact-advice/concepts_brief.md)
*   **Builds on:** [2026-12-23-contact-guard-wiring.md](2026-12-23-contact-guard-wiring.md) (PR 6890)

## Overview

ThumbGate checks each tool call an AI coding agent is about to run, through a PreToolUse hook. The contact guard (`scripts/contact-guard.js`) judges a send to a person (email, Slack DM, text) against five checks: history read, one agent per contact (the *holder*), unseen reply, open promises, and do-not-contact (DNC). By default (`warn`) only DNC refuses; checks 1 to 4 give *advice*, a warning the hook returns with its allow, so the agent reads it before the call runs. An agent is identified by the hook input's `session_id` (or `conversation_id` when a host sends only that); `THUMBGATE_AGENT_ID` is the fallback when the input has neither. An allowed send is *recorded* (`recordAllowed`), which makes that agent the holder for 60 minutes, so a second agent writing to the same person is warned.

The hook script `scripts/hook-pre-tool-use.js` runs in one of two ways:

*   **Paired:** with gate-check (Claude Code plugin, `--with-gate-check`, or `THUMBGATE_HOOK_PAIRED=1`). Gate-check runs `gates-engine` `run()`, which forwards the guard's advice and records allowed sends (PR 6890).
*   **Standalone:** settings-based installs on other hosts (for example Gemini CLI, Codex). The hook calls `runHardFloor()` from `scripts/gates-engine.js`, which returns only the hard floor.

Terms used below:

*   **Hard floor:** the refusals the engine applies before any learned or configured gate (`evaluateUnconditionalHardFloorRaw`). For the guard it holds DNC in every mode, and checks 1 to 4 too when `THUMBGATE_CONTACT_GUARD=block`.
*   **Ask:** the hook's third verdict besides allow and deny: it asks the user to approve the call (`pendingAsk` holds the reason).
*   **`settingsOnlyFloor`:** the standalone hook's own declarative gates and security baseline, which a paired hook leaves to gate-check.
*   **`failOpen(err)`:** logs the error and lets the call through.
*   **Gate ids:** `contact-guard:no-history-read` is check 1, `contact-guard:other-agent` is check 2 (holder).

In standalone mode `main()` runs, in order: the read-only fast path, the hard floor (`runHardFloor`), `settingsOnlyFloor`, the email-strategy, action-context, Siren, shell and navigation checks, then builds its allow (or ask) with any `additionalContext`. Each refusal returns at once.

The advice travels in the same `additionalContext` the standalone hook already uses for lessons and reminders on these hosts, through the same output function (`allowWithContext`). This change reaches the agent wherever that context already does; it does not add host-specific output.

## Problem

On a standalone install the guard is half wired. DNC still refuses (it is a hard floor). But `runHardFloor()` discards `advisories`, so the agent never sees history, holder, unseen-reply or promise advice, and nothing calls `recordAllowed`, so no holder is ever stored and a second agent is never warned. The feature PR 6890 shipped does nothing on these hosts except DNC. Codex review of PR 6890 reported both (comments 5037985506, 5037985518).

## Goals

*   A standalone install gives the same contact advice as a paired one, in the hook's `additionalContext`.
*   A send the standalone hook allows is recorded, so the next agent sees the holder.
*   Nothing else changes: same default, same refusals, same text.

## Non-Goals

*   Changing `scripts/contact-guard.js`, `scripts/gates-engine.js`, the default mode or any other gate.
*   The two other open review findings from PR 6828, the draft that PR 6890 replaced (CLI-review vs hook identity; `send_draft` contents).
*   Sends made through a shell command (for example a CLI mail tool run through `Bash`): `isSend` only looks at tool names.
*   On standalone installs the separate `outbound-email-send` gate refuses `send_message`-style email tools earlier, so in practice this covers replies, forwards, Slack and text sends.

## Plan

In `main()` of `scripts/hook-pre-tool-use.js`:

1.  In the existing `if (!pairedWithGateCheck())` block (after `settingsOnlyFloor`, which may already deny), set `standaloneContact = { ...input, conversation_id: input.conversation_id || input.conversationId, tool_name: toolName, tool_input: effectiveInput }`: the whole hook input with the canonicalised tool name and input, and the conversation id in either spelling, so the guard sees the same agent identity as the hard floor did. (It also keeps `workspace_roots`, which the hard floor does not get; this matters only when the store location depends on the working directory, which is not the default `~/.thumbgate`.) A paired hook leaves it `null`, so gate-check stays the only place that records.
2.  Just before the hook builds its allow (`if (contextParts.length > 0)`), when `standaloneContact` is set:
    *   if an ask is pending, call `guard.evaluateForHook(standaloneContact, { record: false })` (read-only): the call is not a send yet;
    *   otherwise call `guard.recordAllowed(standaloneContact)`. It judges the contact and records the send in one locked transaction, and returns its finding, so the advice and the record agree (no gap between an unlocked read and the write);
    *   if the result is a do-not-contact refusal (`alwaysBlock`, possible only when the entry was added between the hard floor's read and the lock), refuse the call with `block(...)`: the tool has not run yet;
    *   otherwise, if the result has a message, push `ThumbGate contact check (<gate>): <message> (advice only: this send goes ahead, so do not send it again. THUMBGATE_CONTACT_GUARD=block makes this refuse the send.)`. Two guard messages (`unknown-agent`, the lock-timeout `store-unreadable`) end with "send again" or "try again"; the added words stop an agent from sending the same message twice. The message is the engine's; the prefix differs from the engine's `[gate] message` wrapping;
    *   wrap it in `try`/`catch` with `failOpen(err)`, so the guard never breaks a call.

Every deny path in `main()` returns earlier, so this point is reached only when the hook allows (or asks). In `block` mode the hard floor already refused checks 1 to 4, so advice appears only in `warn`. A non-send returns `null` from `evaluateForHook` and `recordAllowed` (the guard's `isSend` exits early).

Cost: a warn-mode send reads `contacts.json` once in the hard floor and once more under the lock, then writes it (3 s lock). A non-send pays a `require`, a `contactsDir` lookup and an `isSend` test, all in memory.

## Alternatives

*   **Have the hook call `evaluateUnconditionalHardFloor()` (already exported, already returns `advisories` with this exact message) instead of `runHardFloor()`, and forward all its advisories.** Not chosen here: it also turns on every other advisory a standalone hook drops today (social-post, Teams-send and secret-guard warnings, demoted floors), a wider change to what agents on these hosts see that deserves its own review, and it still needs the separate record step after the hook's later checks. It would remove one `contacts.json` read. Worth doing as a follow-up that covers all those advisories at once.
*   **Call gate-check's `run()` from the standalone hook.** Rejected: it re-runs every gate the hook already ran (cost and duplicate side effects such as the audit log).
*   **Record inside the guard check.** Rejected for the same reason as in PR 6890: a later check could refuse, leaving a phantom holder.
*   **Leave standalone installs DNC-only and document it.** Rejected: the multi-agent warning is the reason the guard exists, and most non-Claude hosts install standalone.

## Risks and mitigations

*   **Phantom holder:** a host's own permission prompt can refuse a call after the hook allowed it, leaving a holder for a send that did not happen. Same as the paired path; the holder expires after 60 minutes.
*   **Asked, then approved:** a call the hook sends to the user as an ask is never recorded, even if the user approves it, so the next agent gets no holder warning. Same as the paired path (`rememberContactSend` skips `ask`). Accepted: recording an unapproved call is worse.
*   **Lock contention:** `recordAllowed` waits up to 3 s for the store lock. On a timeout it returns `store-unreadable`, which is shown as advice; the send goes ahead unrecorded. Accepted: the guard never blocks a send in `warn` for its own failure.
*   **Block mode race:** the hard floor passed but the locked re-check refuses (another agent claimed the contact in between). The send runs unrecorded with that finding as advice. Same as the paired path.
*   **Unprotected throws:** an error elsewhere in `main()` reaches its top-level catch, which allows with no advice or record. Unchanged by this work.
*   **Two hooks, unpaired:** an install that wires a standalone hook and a separate gate-check without pairing records the send twice for the same agent. Harmless: both writes name the same holder.
*   **Untested branch:** the ask branch (read-only advice, no record) has no test; it needs a gate that asks.
*   More hosts now write to the user's `~/.thumbgate/contacts.json`, which is the intended shared store (one owner, one correspondence).

## Files

*   `scripts/hook-pre-tool-use.js` (edit: as in Plan; a gate-logic path in `config/design-review-policy.json`, hence this review)
*   `tests/contact-guard.test.js` (edit: three tests (the `conversation_id` one covers both spellings) that spawn the hook with a temporary `THUMBGATE_CONTACTS_DIR` and `THUMBGATE_FEEDBACK_DIR`: standalone warn, where a `mcp__Gmail__reply` from agent A gets `contact-guard:no-history-read` advice and is recorded and the same call from agent B gets `contact-guard:other-agent`; a host that sends only `conversation_id` is identified and recorded; a paired hook (`THUMBGATE_HOOK_PAIRED=1`) and `THUMBGATE_CONTACT_GUARD=off` write no `contacts.json`)
*   `docs/designs/2026-12-24-standalone-hook-contact-advice.md` (this doc) and its reviews

## Detailed Implementation Plan

1.  Edit `scripts/hook-pre-tool-use.js` as in Plan (two hunks: the standalone block, and before the final allow).
2.  Add the test in Files. It uses `mcp__Gmail__reply` because the separate `outbound-email-send` gate refuses `send_message`-style names on the standalone hook before this code is reached.
3.  Run `node --test tests/contact-guard.test.js` (42 pass; without step 1 the standalone tests fail), then the hook suites `tests/hook-settings-only-floor.test.js`, `tests/hook-self-protection.test.js`, `tests/hook-no-budget-lockout.test.js`, `tests/plugin-hooks-enforce-gates.test.js`, `tests/cursor-hook-fast-path.test.js`, `tests/gates-engine*.test.js` and the package size checks `tests/package-boundary.test.js`, `tests/public-core-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-package-parity.test.js` (297 pass, 0 fail on 2026-12-24).

<!-- design-review
verdict: GO
doc_sha256: 3a3e20cf0d78cceaeb6eed7e20a50fe6618b3cbc351417fe3eb404fc71e2fb37
author_run: 0a2ceb2d-e9ba-5456-8b06-7bd686313e68
stamped_at: 2026-12-24T13:29:50Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-24-standalone-hook-contact-advice/comprehension.md
report_sha256 comprehension: 0e903a40d1365f44e89b4a61b1e85309425a47a85609ddbbc95cb9ef0d08b7ff
review adversarial: docs/designs/reviews/2026-12-24-standalone-hook-contact-advice/adversarial.md
report_sha256 adversarial: e52aea62c458a477a21c7ef973fc78ad5ddc9e742f8c92fc4b45b72fb4a9694b
review readiness: docs/designs/reviews/2026-12-24-standalone-hook-contact-advice/readiness.md
report_sha256 readiness: edc7fee06f463ed6856dce5c49be73ee63aff76ccba3f23021ce5497bb897b56
-->
