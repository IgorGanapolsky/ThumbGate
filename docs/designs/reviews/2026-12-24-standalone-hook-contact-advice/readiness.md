---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-24-standalone-hook-contact-advice.md
doc_sha256: 3a3e20cf0d78cceaeb6eed7e20a50fe6618b3cbc351417fe3eb404fc71e2fb37
reviewer_run: a6c68eb000d7df1d4
verdict: GO
blockers: 0
---

# Implementation readiness review (final text)

Fresh subagent with the implementation-readiness persona and standard, given the final doc, the adversarial report and the named code. It ran `node --test tests/contact-guard.test.js` (42 pass, 0 fail) and the step-3 suites (297 pass, 0 fail), confirmed the regression by running the base hook in a scratch copy (no advice, no `contacts.json`) against the head hook (`no-history-read` advice, then `other-agent` naming agent-a, store written), and probed block mode, a do-not-contact entry and a call with no identity. It checked that every `block()` in `main()` comes before the new code, that the identity matches the hard floor (both conversation-id spellings), that the ask branch is read-only, that `alwaysBlock` refuses, and that errors fail open.

## Adversarial findings

- M1 resolved (identity fields; both spellings tested). M2 resolved (alternative weighed, follow-up named). M3 resolved (Risks section). M4 partly resolved and recorded honestly: paired, off and conversation-id cases tested; the ask branch recorded as untested; block mode explained and confirmed by probe; a hook-level non-send test not added (guard-level `isSend` cases exist).
- N1-N7 reflected in the final doc and code.
- It noted that a later commit (camelCase id, do-not-contact refusal under the lock, "do not send it again" wording) was not seen by earlier reviewers, and covered it.

## Blockers

None.

## Major

None. A fresh engineer could reproduce the 17-line diff from the Plan without a design choice.

## Nits (recorded, not changed in this PR, to keep the reviewed text final)

1. The do-not-contact refusal found under the lock is untested and reachable only through a race; it is stricter than the paired path, which ignores `recordAllowed`'s result. Follow-up.
2. The advice suffix says "this send goes ahead" on a pending ask, and names block mode during a block-mode race; the `unknown-agent` text plus the suffix reads as a contradiction. Wording follow-up (choose the suffix by `pendingAsk` and `mode()`).
3. "Records each allowed send" is overstated: `unknown-agent`, `unknown-recipient` and an unreadable store return before the write, so those sends are not recorded. Follow-up wording.
4. The Files list omits `.changeset/standalone-hook-contact-advice.md` (added after review, release note only).
5. The identity fallback lists only `THUMBGATE_AGENT_ID`; the code also tries several host session variables. No code effect.
6. No hook-level non-send test.
7. One phase is fine.

Verdict: GO
Blockers: 0
