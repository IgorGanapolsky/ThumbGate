---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-contact-guard-wiring.md
doc_sha256: 1e15bb5204afe19780b0b2bba8dacbe7c4ba0bae756f311210dd3d718198c87c
reviewer_run: a4a50a3059e6adf94
verdict: GO
blockers: 0
---

# Adversarial review (round 3 of 3; rounds 1 and 2 were NO-GO and are described last)

Read: persona, feature-spec standard, the doc, scripts/contact-guard.js, scripts/gates-engine.js, tests/contact-guard.test.js. No Blocker. The wiring is read-only in the hook (record:false), recording happens after the allow and skips deny, block and ask, and the DNC pre-scan is in place at all three early exits.

## Major (as reported) and how each was resolved
1. `THUMBGATE_CONTACT_GUARD=off` disables DNC too, so "no mode may soften alwaysBlock" is false, and the unreadable-store message pointed at `off`. Resolved: the doc now says `off` is a total opt-out including DNC and that there is no DNC-only form; the message no longer suggests `off`.
2. Rejection rationale leans on an unlinked owner decision, and the "stall" claim was unproven because block messages name the command to run. Resolved: the Problem now states the technical reason honestly (an agent without a shell cannot recover; every agent pays a round trip) and quotes the owner decision with its date and channel. No link exists for a chat message; recorded as such.
3. Default weakens the original-incident protection and ships no success metric. Accepted trade-off, written down: checks 2 to 4 advise by default; a follow-up can count advisories per send.
4. Warn mode records and overwrites the holder. Resolved: documented under Accepted trade-offs.
5. The DNC pre-scan misses base64/MIME raw payloads, phone numbers and Slack ids. Resolved: documented under Accepted trade-offs and the code comment softened.

## Nits: addressed in the doc where cheap (DNC entries named, scan cost stated); typo handling and incident citation left as accepted.

## Earlier rounds
Round 1 (NO-GO): the claim "only do-not-contact stops a send" was false because three refusals were alwaysBlock; the unreadable-store message told the agent to move aside the DNC store; no risks section; hook advice text named the wrong remedy. Round 2 (NO-GO): the seed and hashed list were not consulted when the store was unreadable or the recipient unknown. Both were fixed in code (alwaysBlock removed from store-unreadable and unknown-recipient, staticDoNotContact added, advisoryMessage set) and tested.

Verdict: GO
