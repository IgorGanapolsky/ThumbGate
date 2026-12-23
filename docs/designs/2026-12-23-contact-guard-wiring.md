# Contact guard hook wiring: warn by default, block opt-in

*   **Author:** Claude (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-23
*   **Brief:** [concepts_brief.md](reviews/2026-12-23-contact-guard-wiring/concepts_brief.md)

## Overview

ThumbGate checks each tool call an AI coding agent is about to run. Part 1 of the contact guard (PR 6833, merged) added `scripts/contact-guard.js`, a library that judges an outgoing email, Slack DM, text or draft send against five checks. Nothing calls it yet. This change wires it into the hook and sets its default.

Terms: *a send* is a tool call that emails, messages or texts a person (`isSend` in the library). *The five checks* are: history read, one agent per contact, unseen reply, open promises, do-not-contact. *Advice* is a warning shown to the agent while the call still runs. *Hard floor* is the list of refusals the engine applies before any learned or configured gate (`evaluateUnconditionalHardFloorRaw`).

## Problem

Agents on one machine have written to the same person twice and contradicted what another agent promised, because no agent could see what the others had sent. Part 1 can answer that, but it is inert. Its first wiring read `THUMBGATE_CONTACT_GUARD` as defaulting to `block`, so on any machine that merged it every agent send with no recorded history review would be refused. The owner said on 2026-12-23 that his own agents must not be limited. A default that refuses sends is the wrong one; refusing a send to a person who asked not to be contacted is still right.

## Goals

*   A send is checked before it runs, and every agent that sends sees the history, holder and promises for that person.
*   By default nothing but do-not-contact stops a send. The owner or a customer can turn the other four checks into refusals with `THUMBGATE_CONTACT_GUARD=block`.
*   A send that every gate allowed is recorded, so the next check knows the last sender.

## Non-Goals

*   New checks, a Gmail lookup (the guard only knows what is recorded and what its own hook saw), or any change to other gates' block-or-warn policy.
*   Changing `scripts/contact-guard.js` semantics other than the default and its comments.

## Plan

`scripts/contact-guard.js`: `mode()` returns `warn` unless `THUMBGATE_CONTACT_GUARD` is `block` or `off`. Unknown values mean `warn`.

`scripts/gates-engine.js`, in `evaluateUnconditionalHardFloorRaw` right after the existing send gate: call `evaluateForHook(input, { record: false })`. When it returns a result: if the result is `alwaysBlock` (do-not-contact, an unreadable store, an unresolved draft id) or the mode is `block`, return it as the hard floor; otherwise push it onto `advisories` as a warn-only result and carry on. `record: false` keeps the check read-only, because this function can run more than once per call.

`scripts/gates-engine.js`, `run` and `runAsync`: after the output is built, call `rememberContactSend(rawInput, output)`. It parses the hook output, does nothing for a deny, block or ask verdict, and otherwise calls `recordAllowed`, which stores the last sender and holder for each recipient. It catches every error, so a broken store never breaks a call.

In `warn` mode the allowed send is recorded too, so the holder is known when someone later opts into `block`.

Failure behavior: an unreadable `contacts.json` is an `alwaysBlock` refusal in every mode but `off`, with the text that says how to move the file aside. This is deliberate: an unreadable store hides a do-not-contact entry.

## Alternatives

*   **Default `block` (the first wiring).** Rejected: it limits the owner's own agents, which he ruled out on 2026-12-23.
*   **Default `off` with do-not-contact only.** Rejected: agents then get no history or holder advice, which is the whole point of part 1.
*   **Record inside the check instead of after the allow.** Rejected: another gate could refuse the call after the guard recorded it, leaving a holder for a send that never happened.
*   **Soften do-not-contact in `warn`.** Rejected: it is a person's own request, so no default may bend it.

## Files

*   `scripts/gates-engine.js` (edit: the hard-floor call and `rememberContactSend`; gate-logic path)
*   `scripts/contact-guard.js` (edit: default mode and header comment)
*   `scripts/outreach-ledger.js`, `bin/cli.js` (edit: ledger shares the hashed-domain matcher; `thumbgate contacts` command)
*   `tests/contact-guard.test.js` (edit: default is `warn`, `block` opt-in, do-not-contact blocks in the default), `tests/outbound-as-user-evidence.test.js`, `tests/repeat-mistake-gates.test.js` (edit: set `off` where they test other gates)
*   `.claude/skills/outreach-do-not-contact/SKILL.md`, `docs/CLI-REFERENCE.md`, `.changeset/contact-guard.md` (edit: wording)
*   `docs/designs/2026-12-23-contact-guard-wiring.md` (this doc)

## Detailed Implementation Plan

1. Change `mode()` and the header comment in `scripts/contact-guard.js`.
2. Wire the call and `rememberContactSend` in `scripts/gates-engine.js`.
3. Tests: with the variable unset, `mode()` is `warn`, a send with no history review passes with an advisory naming `contact-guard:no-history-read`; with `block` the same send is refused; a do-not-contact recipient is refused in the default; `off` disables.
4. Run `tests/contact-guard.test.js`, `outbound-as-user-evidence`, `repeat-mistake-gates` and the three bundle ceiling tests.

## Accepted trade-offs

*   With the default, the one agent per contact and unseen-reply checks only advise. A second agent can still write to the same person; it is told who wrote last. An owner who wants a refusal sets `block`.
*   A send through a tool with no ThumbGate hook is invisible to the guard.
