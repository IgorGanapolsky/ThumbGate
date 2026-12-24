# Contact-guard advice and send record on the standalone hook

*   **Author:** Claude (Elephant)
*   **Status:** Implemented on this branch; the test named below was run and passes (and fails without the change).
*   **Date:** 2026-12-24
*   **Brief:** [concepts_brief.md](reviews/2026-12-24-standalone-hook-contact-advice/concepts_brief.md)
*   **Builds on:** [2026-12-23-contact-guard-wiring.md](2026-12-23-contact-guard-wiring.md) (PR 6890)

## Overview

ThumbGate checks each tool call an AI coding agent is about to run, through a PreToolUse hook. The contact guard (`scripts/contact-guard.js`) judges a send to a person (email, Slack DM, text) against five checks: history read, one agent per contact (the *holder*), unseen reply, open promises, and do-not-contact (DNC). By default (`warn`) only DNC refuses; checks 1 to 4 give *advice*, a warning returned to the agent while the call runs. An allowed send is *recorded* (`recordAllowed`), which makes that agent the holder for 60 minutes, so a second agent writing to the same person is warned.

The hook script `scripts/hook-pre-tool-use.js` runs in one of two ways:

*   **Paired:** with gate-check (Claude Code plugin, `--with-gate-check`, or `THUMBGATE_HOOK_PAIRED=1`). Gate-check runs `gates-engine` `run()`, which forwards the guard's advice and records allowed sends (PR 6890).
*   **Standalone:** settings-based installs on other hosts (for example Gemini CLI, Codex). The hook calls `runHardFloor()` from `scripts/gates-engine.js`, which returns only the hard floor.

## Problem

On a standalone install the guard is half wired. DNC still refuses (it is a hard floor). But `runHardFloor()` discards `advisories`, so the agent never sees history, holder, unseen-reply or promise advice, and nothing calls `recordAllowed`, so no holder is ever stored and a second agent is never warned. The feature PR 6890 shipped does nothing on these hosts except DNC. Codex review of PR 6890 reported both (comments 5037985506, 5037985518).

## Goals

*   A standalone install gives the same contact advice as a paired one, in the hook's `additionalContext`.
*   A send the standalone hook allows is recorded, so the next agent sees the holder.
*   Nothing else changes: same default, same refusals, same text.

## Non-Goals

*   Changing `scripts/contact-guard.js`, `scripts/gates-engine.js`, the default mode or any other gate.
*   The two other open P2s from PR 6828 (CLI-review vs hook identity; `send_draft` contents).

## Plan

In `main()` of `scripts/hook-pre-tool-use.js`:

1.  In the existing `if (!pairedWithGateCheck())` block (after `settingsOnlyFloor`, which may already deny), set `standaloneContact = { tool_name, tool_input: effectiveInput, session_id, cwd? }`, the canonicalised call. A paired hook leaves it `null`, so gate-check stays the only place that records, and nothing is recorded twice.
2.  Just before the hook builds its allow (`if (contextParts.length > 0)`), when `standaloneContact` is set:
    *   call `guard.evaluateForHook(standaloneContact, { record: false })` (read-only); if it returns a message, push `ThumbGate contact check (<gate>): <message> (advice only: THUMBGATE_CONTACT_GUARD=block makes this refuse the send.)`, the same wording the engine uses;
    *   if no `ask` is pending (`pendingAsk` empty), call `guard.recordAllowed(standaloneContact)`.
    *   Wrap both in `try`/`catch` with `failOpen(err)`, so the guard never breaks a call.

Every deny path in `main()` returns earlier, so this point is reached only when the hook allows (or asks). In `block` mode the hard floor already refused checks 1 to 4, so advice appears only in `warn`. A non-send returns `null` from `evaluateForHook` and `recordAllowed` (the guard's `isSend` exits early).

Cost: one read of `contacts.json` per send and one locked write after an allow, the same as the paired path. Non-sends pay one `isSend` test.

## Alternatives

*   **Make `runHardFloor()` return advisories.** Rejected: it has other callers that expect only the hard floor, and recording must still happen after the hook's own later checks allow, which `runHardFloor` cannot know.
*   **Call gate-check's `run()` from the standalone hook.** Rejected: it re-runs every gate the hook already ran (cost and duplicate side effects such as the audit log).
*   **Record inside the guard check.** Rejected for the same reason as in PR 6890: a later check could refuse, leaving a phantom holder.
*   **Leave standalone installs DNC-only and document it.** Rejected: the multi-agent warning is the reason the guard exists, and most non-Claude hosts install standalone.

## Accepted trade-offs

*   A host's own permission prompt can still refuse a call after the hook allowed it, leaving a holder for a send that did not happen. The paired path has the same limit; the holder expires after 60 minutes.

## Files

*   `scripts/hook-pre-tool-use.js` (edit: as in Plan; a gate-logic path in `config/design-review-policy.json`, hence this review)
*   `tests/contact-guard.test.js` (edit: one test that spawns the hook standalone with `THUMBGATE_HOOK_PAIRED=0`, `THUMBGATE_CONTACT_GUARD=warn` and a temporary `THUMBGATE_CONTACTS_DIR`; a `mcp__Gmail__reply` from agent A gets `contact-guard:no-history-read` advice and is recorded; the same call from agent B gets `contact-guard:other-agent` advice)
*   `docs/designs/2026-12-24-standalone-hook-contact-advice.md` (this doc) and its reviews

## Detailed Implementation Plan

1.  Edit `scripts/hook-pre-tool-use.js` as in Plan (two hunks: the standalone block, and before the final allow).
2.  Add the test in Files. It uses `mcp__Gmail__reply` because the separate `outbound-email-send` gate refuses `send_message`-style names on the standalone hook before this code is reached.
3.  Run `tests/contact-guard.test.js` (expect 40 pass; 39 pass and 1 fail without step 1), `tests/hook-pre-tool-use*.test.js`, `tests/gates-engine*.test.js`, and the package size checks `tests/package-boundary.test.js`, `tests/public-core-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-package-parity.test.js`.
