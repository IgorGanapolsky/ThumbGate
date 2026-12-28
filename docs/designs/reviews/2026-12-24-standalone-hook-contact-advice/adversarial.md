---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-standalone-hook-contact-advice.md
doc_sha256: b61444d65cd42f1fd835d9ad55baad80ec98d9ba080cf2a77894ea4180133b66
reviewer_run: a331434cca5ac7ac1
verdict: GO
blockers: 0
---

# Adversarial design review

Fresh subagent with the design-critic persona and the feature-spec standard; read the doc and the linked code, ran `node --test tests/contact-guard.test.js` (40 pass) and fed the standalone hook payloads by hand. Confirmed: every deny path returns before the new code; a paired hook leaves `standaloneContact` null; block mode already refuses checks 1-4 in the hard floor; off mode returns null; errors fail open; no double record in one process.

## Blockers

None.

## Major

- **M1.** The standalone object copied only `session_id`/`sessionId` and `cwd`, dropping `conversation_id` and `workspace_roots` that the hard floor and `evaluateForHook` use. Repro: a `conversation_id`-only payload got `unknown-agent` advice and was never recorded, while the hard floor identified it. *Resolved:* the object is now `{ ...input, tool_name, tool_input }`; a test covers a `conversation_id`-only host.
- **M2.** The reason for rejecting "make runHardFloor return advisories" did not hold; calling the exported `evaluateUnconditionalHardFloor` was not considered, and it would also restore other dropped advisories. *Resolved:* Alternatives now evaluates it with its trade-offs (wider change to every standalone advisory) and names it as a follow-up.
- **M3.** No Risks section: 3 s lock timeout fails silently, asked-then-approved sends never recorded, unprotected throws, double record when two hooks are wired unpaired, more hosts writing `~/.thumbgate/contacts.json`. *Resolved:* a Risks and mitigations section lists each.
- **M4.** Tests did not cover paired mode, off mode, non-sends or the M1 payload. *Resolved in part:* tests added for a paired hook and off mode writing nothing, and the `conversation_id` host. Not added: a pending-ask test and a block-mode duplicate-advice test (block mode's hard floor refuses before this code; an ask needs a gate that asks).

## Nits

- **N1.** Cost figures wrong (three reads, not one). *Resolved:* now two reads and one write, after N2.
- **N2.** Advice came from an unlocked read before the locked record; use `recordAllowed`'s return as the advice. *Resolved:* done; an ask still uses the read-only call.
- **N3.** Block-mode race leaves a send unrecorded. *Resolved:* listed under Risks.
- **N4.** Test not sealed: set `THUMBGATE_FEEDBACK_DIR`. *Resolved.*
- **N5.** Shell sends and the earlier `outbound-email-send` refusal belong in Non-Goals. *Resolved.*
- **N6.** "Same wording" is only the same message; the prefix differs. *Resolved:* reworded.
- **N7.** Give the exact command and output relied on. *Resolved:* Status gives both.

Verdict: GO
Blockers: 0
