---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-04-field-feedback-a-plus.md
doc_sha256: c0a4b7e6eb2397e257473aa1c4ee6303a94b9d8460490e5bf48e446fdb917161
reviewer_run: subagent:a38ad2fd9a298f120
verdict: GO
blockers: 0
---

# Implementation readiness review (Goldfish)

There were four rounds. Each round was a fresh reviewer that read the doc, both earlier reports and the code. Rounds 1 to 3 returned NO-GO, and every finding was fixed before the next round. Round 4 read the final text and returned GO with 0 blockers.

## Round 4 (final): GO, 0 blockers, 0 major, 6 minor

The doc and the code agree on every safety rule, and each rule has a test. The reviewer checked:
- the fast path
- the time budget
- Cursor
- the gates-engine changes
- startup order
- the feedback message
- deploy proof
- lesson retirement
- consolidation
- packaging
- the changeset

| Minor finding | Resolution |
| --- | --- |
| Protected words had no named fixture. | Added: "fast path sends reads naming whole-text hard-block words to the full check". |
| The block-log token mask also hides long paths. | Accepted. Hiding too much is safe, and a follow-up can narrow the mask. |
| A Cursor shell timeout that is allowed goes only to the audit trail, not the block log. | Follow-up. The audit trail still records it. |
| Cursor `cursor-pretool` denies are not in the block log. | Follow-up. This path was already listed as pre-existing. |
| `earnedHardBlock` reads `process.env`. | No effect on the CLI. Noted. |
| "Engine cannot load" is tested only through a floor that throws. | Both share the same try block, so the existing test covers it. |

## Round 3: NO-GO, 1 blocker (fixed in f4a1fc3)

- **BLOCKER:** skipping per-call lessons by default also dropped the opt-in `THUMBGATE_STRICT_KNOWLEDGE_CONFLICT` deny. Fix: gate-check keeps lesson retrieval on in that mode. Tests now cover the default skip and both opt-ins.
- **Minor:**
  - The 3-repeat retirement rule gets its own test.
  - A thrown full check now logs its error.
  - The doc lists every deploy and health tool.

## Round 2: NO-GO, 1 blocker (fixed in c693e68)

- **BLOCKER:** no test reached the fail-closed branch for unusable gate patterns or unreadable files. Fix: tests added.
- **Major:**
  - A timed-out command that was then denied was recorded as allowed. It is now recorded only on the allow path.
  - The Cursor MCP agent-config timeout deny had no end-to-end test. Test added.
- **Minor:**
  - Tests now use their own feedback folder.
  - When the gate state is unknown, the thumbs-down message makes no claim either way.
  - The doc lists every health read.
  - The changeset names the strict-mode deny.

## Round 1: NO-GO, 4 blockers (fixed in a2c23b6)

- **BLOCKERS:**
  - The secret and canary fallthrough was untested. Tests added. This also fixed the canary check reading `process.env` instead of the env it was passed.
  - The Claude Code floor-error deny was untested. Tests added.
  - The default feedback-folder search was untested. Tests added.
  - `gateCheck` allowed when its payload or check failed to load. It now denies.
- **Major:**
  - The doc gave the hand-off order as fast path first. It now matches the code: hand-off first.
  - The final adversarial fixes had not been re-checked. This round checked them.
- **Minor:**
  - `date` was removed from the read verbs.
  - A bare `http` word is no longer a health read.
  - Each timeout deny writes one block-log line.
  - Cursor denies name the real gate.
