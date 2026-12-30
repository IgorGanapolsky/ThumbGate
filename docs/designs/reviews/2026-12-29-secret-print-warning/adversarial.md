---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-29-secret-print-warning.md
doc_sha256: c80491fdf6adc893d27bc9baf1a7b9ec225f42e193f056203f174be484b780ee
reviewer_run: a8b24e578c390582b
verdict: GO
blockers: 0
---

# Adversarial review (third round)

Static reading of the doc and linked code; nothing was executed by the reviewer.

## Blockers

None. The advisory leaves `deny`, `approve` and `ask` results unchanged, the public-key exemption is narrow, and no crash or catastrophic regex was found under the 20,000 character cap.

## Major

1. Text appended to another gate's warning shares its budget entry and can be hidden before it was ever shown. **Resolved:** recorded under "Risks and accepted trade-offs".
2. After a declined strict prompt, a retry in the same session is not asked again, and each shown warning uses a session slot. **Resolved:** recorded under Risks; the strict-mode sentence now says it is one prompt per session.
3. Tests did not cover `run`, `runAsync` or strict mode. **Resolved:** end-to-end test added to `tests/secret-print-gate.test.js`.

## Nit

The Cursor shell path has no warning budget; `SSH_PUBLIC_KEY_RE` is used at three sites; `THUMBGATE_GOVERNANCE_MODE=live` also turns on strict mode; a lead warning can reach the Slack notifier. **Resolved:** all four stated in the doc.

# Earlier rounds

- Round 1 (reviewer run a90c8fe2f5b369eb2, NO-GO): a `warn` gate in `default.json` could pre-empt later denies (Blocker); `$STRIPE_SECRET_KEY` and similar were missed (Blocker); quoting, redirect, environment-dump and suffixed public-key gaps (Major). **Resolved** by the advisory rewrite, the name pattern, per-segment checks and tests.
- Round 2 (reviewer run ac1979b863d83267e, NO-GO): the doc wrongly said a warning never stops a command in strict mode (Blocker); warning budget, spaced `> /dev/stderr` (Major); public-key lookaheads, no length cap, clipping, hook path scope (Nit). **Resolved** in code (redirect, lookaheads, cap) and in the doc.
