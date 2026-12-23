# Contact guard hook wiring: warn by default, block opt-in

*   **Author:** Claude (Elephant)
*   **Status:** Implemented on this branch (PR 6828), awaiting review
*   **Date:** 2026-12-23
*   **Brief:** [concepts_brief.md](reviews/2026-12-23-contact-guard-wiring/concepts_brief.md)

## Overview

ThumbGate checks each tool call an AI coding agent is about to run. Part 1 of the contact guard (PR 6833, merged) added `scripts/contact-guard.js`, a library that judges an outgoing email, Slack DM, text or draft send against five checks. Nothing calls it yet. This change wires it into the hook and sets its default.

Terms: *a send* is a tool call that emails, messages or texts a person (`isSend` in the library). *The five checks* are: history read, one agent per contact, unseen reply, open promises, do-not-contact. *Advice* is a warning shown to the agent while the call still runs. *Holder* is the agent that sent to a person most recently (within 60 minutes), recorded by `recordAllowed`. *History read* is the agent's recorded review of its inbox, sent and trash with that person. *Unseen reply* means the person wrote back and the owner has not run `thumbgate contacts seen`. *Open promise* is a commitment recorded with `thumbgate contacts commit`. *`alwaysBlock`* is a flag the library sets on a refusal that no mode may soften; after this change only do-not-contact carries it. *Hard floor* is the list of refusals the engine applies before any learned or configured gate (`evaluateUnconditionalHardFloorRaw`).

## Problem

Agents on one machine have written to the same person twice and contradicted what another agent promised, because no agent could see what the others had sent. Part 1 can answer that, but it is inert. Part 1 as merged reads `THUMBGATE_CONTACT_GUARD` as defaulting to `block` and marks three more refusals (`store-unreadable`, `unknown-recipient`, the lock failure) as `alwaysBlock`. Once wired, that would refuse every agent send with no recorded history review, and any send through a mail tool whose recipient field the library does not recognise (for example `recipient_email`). The owner (Igor) said on 2026-12-23 (project chat, "never limit any of our agents. all of our agents fully unleashed") that his own agents must not be limited. A default that refuses sends is the wrong one; refusing a send to a person who asked not to be contacted is still right.

## Goals

*   A send is checked before it runs, and every agent that sends sees the history, holder and promises for that person.
*   By default only do-not-contact stops a send. Every other finding, including an unreadable store, a lock failure or a recipient the guard cannot identify, is advice. The owner or a customer can turn the other four checks into refusals with `THUMBGATE_CONTACT_GUARD=block`.
*   A send that every gate allowed is recorded, so the next check knows the last sender.

## Non-Goals

*   New checks, a Gmail lookup (the guard only knows what is recorded and what its own hook saw), or any change to other gates' block-or-warn policy.
*   Changing the five checks. `scripts/contact-guard.js` changes only in its default, its header comments, which refusals carry `alwaysBlock`, and the text of the unreadable-store message.

## Plan

`scripts/contact-guard.js`: `mode()` returns `warn` unless `THUMBGATE_CONTACT_GUARD` is `block` or `off`. Unknown values mean `warn`. `alwaysBlock` is removed from `store-unreadable` (both places) and `unknown-recipient` (both places); do-not-contact keeps it. The unreadable-store message now tells the agent to stop and tell the owner and not to move `contacts.json` aside, because that file holds the owner's do-not-contact entries.

`scripts/gates-engine.js`, in `evaluateUnconditionalHardFloorRaw` right after the existing send gate: call `evaluateForHook(input, { record: false })`. When it returns a result: if the result is `alwaysBlock` (do-not-contact, an unreadable store, an unresolved draft id) or the mode is `block`, return it as the hard floor; otherwise push it onto `advisories` (the list of warnings the hook returns to the agent with an allowed call) as a warn-only result with `advisoryMessage` set to the finding plus "advice only: THUMBGATE_CONTACT_GUARD=block makes this refuse the send", so the agent is not told that strict enforcement would block it. `record: false` keeps the check read-only, because this function can run more than once per call.

`scripts/gates-engine.js`, `run` and `runAsync`: after the output is built, call `rememberContactSend(rawInput, output)`. It parses the hook output, does nothing for a deny, block or ask verdict (an `ask` send that a person later approves is therefore not recorded), and otherwise calls `recordAllowed`, which works out recipients from the call's own input (not a result of the first check) and stores the last sender and holder for each recipient. It catches every error, so a broken store never breaks a call.

In `warn` mode the allowed send is recorded too, so the holder is known when someone later opts into `block`.

Failure behavior: an unreadable or locked `contacts.json`, a mail tool with no recognisable recipient field, and a draft id that is not recorded all produce advice in `warn` mode and a refusal in `block` mode. This follows the owner's rule that agents are not limited by default. The cost is that, while the store is unreadable, the owner's own do-not-contact entries in it are not applied; the shipped hashed list and the private seed are still read. The advice says so.

## Alternatives

*   **Default `block` (the first wiring).** Rejected: it limits the owner's own agents, which he ruled out on 2026-12-23.
*   **Default `off` with do-not-contact only.** Rejected: agents then get no history or holder advice, which is the whole point of part 1.
*   **Record inside the check instead of after the allow.** Rejected: another gate could refuse the call after the guard recorded it, leaving a holder for a send that never happened.
*   **Soften do-not-contact in `warn`.** Rejected: it is a person's own request, so no default may bend it.

## Files

*   `scripts/gates-engine.js` (edit: the hard-floor call and `rememberContactSend`; gate-logic path)
*   `scripts/contact-guard.js` (edit: default mode, which refusals carry `alwaysBlock`, message text, header comment)
*   `scripts/outreach-ledger.js` and `bin/cli.js` (edit: already part of this PR from part 2: the ledger check also reads the hashed do-not-contact domains, and the CLI routes `thumbgate contacts`; this doc changes neither)
*   `tests/contact-guard.test.js` (edit: default is `warn`, `block` opt-in, do-not-contact blocks in the default), `tests/outbound-as-user-evidence.test.js`, `tests/repeat-mistake-gates.test.js` (edit: set `off` where they test other gates)
*   `.claude/skills/outreach-do-not-contact/SKILL.md`, `docs/CLI-REFERENCE.md`, `.changeset/contact-guard.md` (edit: wording)
*   `docs/designs/2026-12-23-contact-guard-wiring.md` (this doc)

## Detailed Implementation Plan

1. Change `mode()` and the header comment in `scripts/contact-guard.js`.
2. Wire the call and `rememberContactSend` in `scripts/gates-engine.js`.
3. Tests (`tests/contact-guard.test.js`): a mail-named tool with an unrecognised recipient key, and an unreadable `contacts.json`, advise in the default and refuse in `block`; with the variable unset, `mode()` is `warn`, a send with no history review passes with an advisory naming `contact-guard:no-history-read`; with `block` the same send is refused; a do-not-contact recipient is refused in the default; `off` disables.
4. Run `tests/contact-guard.test.js`, `tests/outbound-as-user-evidence.test.js`, `tests/repeat-mistake-gates.test.js` (these two set the guard to `off` because they test other gates) and the file-count ceilings in `tests/package-boundary.test.js`, `tests/public-core-boundary.test.js` and `tests/public-bundle-ratchet.test.js`.

## Accepted trade-offs

*   With the default, the one agent per contact and unseen-reply checks only advise. A second agent can still write to the same person; it is told who wrote last. An owner who wants a refusal sets `block`.
*   A send through a tool with no ThumbGate hook is invisible to the guard.
*   In `block` mode the claim is not atomic: the hook checks read-only and records after the allow, so two agents sending in the same moment can both pass. Recording inside the check was rejected above for a worse reason (a phantom holder). The second record re-judges under the lock and is discarded.
*   Recording is best effort: with no agent identity, a lock timeout or an exception, the send is not recorded.
*   An unknown value of `THUMBGATE_CONTACT_GUARD` (a typo such as `blok`) means `warn`. The changeset and CLI reference name the three values.

## Risks and mitigations

*   **Cost:** the check runs in the hard floor, which can run more than once per call; `isSend` returns early for every non-send call, so ordinary calls pay one function call. A send reads and rewrites `contacts.json` under a 3 s lock once, after the allow.
*   **Unbounded growth:** `inbound` and `threads` are not capped (only `reviews` is). Accepted for now; a person has few threads.
*   **Advisory fatigue:** advice repeats on each send with no history read. Accepted: it is the signal that tells an agent to read the history.
*   **How the owner knows the default is advisory:** the advice text says `block` exists; the changeset and `docs/CLI-REFERENCE.md` state the default.
*   **Success measure:** the advisories are returned to the agent; a follow-up can count them with `recordStat`, as neighbouring content checks do.
