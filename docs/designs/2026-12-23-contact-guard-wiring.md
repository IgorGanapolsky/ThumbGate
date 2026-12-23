# Contact guard hook wiring: warn by default, block opt-in

*   **Author:** Claude (Elephant)
*   **Status:** Implemented on this branch (PR 6828); this review is retrospective because the wiring and tests exist, and the tests named below were run and pass.
*   **Date:** 2026-12-23
*   **Brief:** [concepts_brief.md](reviews/2026-12-23-contact-guard-wiring/concepts_brief.md)

## Overview

ThumbGate is a tool that checks each tool call an AI coding agent is about to run, through a PreToolUse hook (`scripts/gates-engine.js` is its engine). Part 1 of the contact guard (PR 6833, merged) added `scripts/contact-guard.js`, a library that judges an agent's email, Slack DM, text or draft send to a person against five checks. Nothing called it. This change (part 2, PR 6828) calls it from the engine and sets its default.

Terms:

*   **Send:** a tool call that emails, messages or texts a person (`isSend` in the library).
*   **The five checks:** (1) history read, (2) one agent per contact, (3) unseen reply, (4) open promises, (5) do-not-contact.
*   **History read:** the agent ran `thumbgate contacts review` for that person (a recorded list of the threads it read in inbox, sent and trash).
*   **Holder:** the agent that most recently sent to a person (within 60 minutes), stored by `recordAllowed`.
*   **Unseen reply:** the person wrote back and the owner has not run `thumbgate contacts seen`. **Open promise:** a commitment stored with `thumbgate contacts commit`.
*   **Do-not-contact (DNC):** a person who asked not to be contacted, from three sources: the owner's entries in `contacts.json`, domains in `config/dnc-domain-hashes.json` (SHA-256 hashes, so the public repo names no one), and the private outreach seed (`THUMBGATE_OUTREACH_SEED`).
*   **Advice:** a warning the hook returns to the agent while the call still runs. **Refusal:** the hook denies the call.
*   **`alwaysBlock`:** a flag on a refusal that no mode except `off` may soften. `off` switches the whole guard off, DNC included, and is the owner's total opt-out. After this change only a DNC result carries it.
*   **Hard floor:** the refusals the engine applies before any learned or configured gate (`evaluateUnconditionalHardFloorRaw`).

## Problem

Agents on one machine wrote to the same person twice and contradicted what another agent had promised, because no agent could see what the others sent. Part 1 answers that but was inert. As merged it defaults to `block` and marks three refusals (`store-unreadable`, `unknown-recipient`, the lock failure) `alwaysBlock`. Once wired, it would refuse every send with no recorded history read, and every send through a mail tool whose recipient field the library does not recognise (for example `recipient_email`).

Igor, the owner, decided on 2026-12-23 (project chat, "never limit any of our agents. all of our agents fully unleashed") that his own agents are not to be limited. The technical reason agrees: a refusal that depends on a record an agent must first create (a history read) stops every agent that cannot create it. The block text names the command, so an agent with a shell recovers in one step, but one without a shell (a hosted MCP caller) cannot, and every agent pays an extra round trip per person. Refusing a send to someone who asked not to be contacted is a different matter and stays.

## Goals

*   A send is checked before it runs; agents that send see the history, holder and promises for that person.
*   By default only DNC stops a send. Every other finding, including an unreadable store, a lock failure or a recipient the guard cannot identify, is advice. An owner or a customer can make checks 1 to 4 refuse with `THUMBGATE_CONTACT_GUARD=block`.
*   DNC from the shipped hashes and the private seed holds even when the store is unreadable or the recipient field is unknown.
*   A send that every gate allowed is recorded, so the next check knows the holder.

## Non-Goals

*   New checks, a Gmail lookup, or a change to other gates' block-or-warn policy.
*   The part 2 pieces that landed earlier on this branch and are not edited here: `scripts/outreach-ledger.js` (its check also reads the hashed domains) and `bin/cli.js` (routes `thumbgate contacts`).
*   Changing the five checks. `scripts/contact-guard.js` changes only in its default, which refusals carry `alwaysBlock`, one message, a DNC pre-scan and comments.

## Plan

`scripts/contact-guard.js`:

*   `mode()` returns `warn` unless `THUMBGATE_CONTACT_GUARD` is `block` or `off`; unknown values mean `warn`.
*   `alwaysBlock` is removed from `store-unreadable` (both places) and `unknown-recipient` (both places). DNC keeps it. The lock failure is the second `store-unreadable` place.
*   New `staticDoNotContact(toolInput, known)`: when the store cannot be read, or the recipient or reply thread cannot be identified, it scans every email address in the whole call input (a match that does not parse is skipped) (also fields the guard does not know) against the shipped hashes and the seed only, and returns an `alwaysBlock` DNC result on a match. Cost: only on those three early exits. Trade-off: an address in the body that is DNC also stops that call, which fails safe.
*   The unreadable-store message now says to stop and tell the owner, and not to move `contacts.json` aside, since it holds the owner's DNC entries.

`scripts/gates-engine.js`, in `evaluateUnconditionalHardFloorRaw` after the existing send gate: call `evaluateForHook(input, { record: false })` (read-only, because this function can run more than once per call). If the result is `alwaysBlock` or the mode is `block`, return it as the hard floor. Otherwise push it onto `advisories` through `warnOnlyResult` with `advisoryMessage` set to the finding plus "advice only: THUMBGATE_CONTACT_GUARD=block makes this refuse the send", so the agent is not told that strict enforcement would block it.

`scripts/gates-engine.js`, `run` and `runAsync`: after the hook output is built, call `rememberContactSend(rawInput, output)`. It does nothing for a deny, block or ask verdict, and otherwise calls `recordAllowed` with the call's own input, which stores the holder and last send for each recipient. It catches every error. The `warn` mode records too, so a later opt-in to `block` finds the holder.

## Alternatives

*   **Default `block` (part 1 as merged).** Rejected: it stalls every agent without a recorded history read, the situation the owner ruled out.
*   **Default `off`.** Rejected (and `off` has no DNC-only form): agents then get no history, holder or promise advice, which is the purpose of part 1.
*   **Hybrid chosen: advice for checks 1 to 4, refusal when DNC is known or knowable.** Chosen over per-check modes (for example block only `other-agent`) because one switch is easier to explain and `block` is rarely wanted; per-check modes can follow if an owner asks. Escalating to refusal after N ignored advisories was rejected as unpredictable.
*   **Record inside the check instead of after the allow.** Rejected: another gate could refuse after the guard recorded, leaving a holder for a send that never happened (a phantom holder).
*   **Soften DNC in `warn`.** Rejected: it records a person's own request.

## Files

*   `scripts/gates-engine.js` (edit: the hard-floor call and `rememberContactSend`; a gate-logic path in `config/design-review-policy.json`, hence this review)
*   `scripts/contact-guard.js` (edit: as in Plan)
*   `tests/contact-guard.test.js` (edit: default is `warn`; `block` is opt-in; a mail tool with an unrecognised recipient key and an unreadable store advise in the default and refuse in `block`; hashed DNC still blocks in both when the store is unreadable or the key is unknown, and an unparseable address in the call does not stop the scan; `run()` records an allowed send and records nothing for a refused one)
*   `tests/outbound-as-user-evidence.test.js`, `tests/repeat-mistake-gates.test.js` (edit: set the guard to `off`, because they test other gates, so this is not a policy change)
*   `.claude/skills/outreach-do-not-contact/SKILL.md`, `docs/CLI-REFERENCE.md`, `.changeset/contact-guard.md` (edit: wording)
*   `docs/designs/2026-12-23-contact-guard-wiring.md` (this doc)

## Detailed Implementation Plan

1. `mode()`, `alwaysBlock` and the message in `scripts/contact-guard.js`; add `staticDoNotContact` and call it at the three early exits of `evaluate`.
2. Wire the call and `rememberContactSend` in `scripts/gates-engine.js`.
3. Tests as listed in Files. Run `tests/contact-guard.test.js`, `tests/outbound-as-user-evidence.test.js`, `tests/repeat-mistake-gates.test.js`, and the file-count ceilings in `tests/package-boundary.test.js`, `tests/public-core-boundary.test.js` and `tests/public-bundle-ratchet.test.js`.

## Accepted trade-offs

*   By default checks 1 to 4 only advise: a second agent can still write to the same person and is told who wrote last, and a message that contradicts an open promise goes out with a warning. `block` is the only protection against the original incident; nothing ships to measure how often advice is heeded. An owner who wants a refusal sets `block`.
*   While `contacts.json` is unreadable, the owner's own DNC entries in it are not applied. The shipped hashes and the private seed still are (`staticDoNotContact`), so the exposure is limited to the owner's own entries in the unreadable file (per-person and per-domain entries added with `thumbgate contacts dnc`). The advice tells the agent to stop and tell the owner.
*   A send through a tool with no ThumbGate hook is invisible to the guard.
*   In `block` mode the hold is not atomic: the hook checks read-only and records after the allow, so two agents sending in the same moment can both pass, and the second `recordAllowed` re-judges under the lock, returns a refusal that is discarded, and records nothing (the second send still goes out).
*   Recording is best effort: it is skipped with no agent identity, on a lock timeout, on any exception, and for an `ask` send that a person later approves.
*   In `warn` mode a send that drew an `other-agent` advisory still goes out and `recordAllowed` then makes the sender the holder. Two agents alternating on one person each see the other as holder; the advice stays accurate (it names who sent last) but is not a lock.
*   `staticDoNotContact` reads email addresses in the JSON of the call only. It does not decode base64 or MIME `raw` payloads, and it does not look for DNC phone numbers or Slack ids. At the three gap exits those sends advise rather than refuse. "Never reached through a gap" in the code comment means: not through an unknown field holding a plain address.
*   A DNC match on any plain address in the call, such as a quoted reply chain, also stops that call at the three gap exits, and only `off` or editing the hashes lifts it.
*   A typo in `THUMBGATE_CONTACT_GUARD` (for example `blok`) means `warn`. The changeset and CLI reference name the three values.
*   `inbound` and `threads` in `contacts.json` are not capped (only `reviews` is). A person has few threads.
*   Advice repeats on each send with no history read. It is the signal that tells an agent to read the history.
*   `warnOnlyResult` counts warn fires, and the hard floor can run more than once per call, so the `contact-guard` warn counts can run high. No success metric ships here; a follow-up can count advisories per send.
*   Cost: `isSend` exits early for every non-send call. A send does one read of `contacts.json`, and after the allow one locked read and write (3 s lock).

<!-- design-review
verdict: GO
doc_sha256: f27bd5f5914bcaa0b6e7cc88c71ceecb27b5ddf5a5f656517e4a61869165d39e
author_run: session_01XTbxEZapcndBaMxw8LNN2A
stamped_at: 2026-12-23T14:39:56Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-23-contact-guard-wiring/comprehension.md
report_sha256 comprehension: 32df6574b3fb895a974b9fabd3a1c89070151bcf87c3ecdcacd9edc4eda548df
review adversarial: docs/designs/reviews/2026-12-23-contact-guard-wiring/adversarial.md
report_sha256 adversarial: f73b9e5de9db783f290ef3f5f07dcb93a8dad79cbf97c26d73f76a21bccbe4f2
review readiness: docs/designs/reviews/2026-12-23-contact-guard-wiring/readiness.md
report_sha256 readiness: c974e0ce8780a1e9dbc8e8a6d8bc474ede08b5f426047d92352d9b5a50eb04ae
-->
