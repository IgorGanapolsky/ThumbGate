---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-14-ship-gate-token-patterns.md
doc_sha256: e534ec1bc0128d2715a3f934f3df5de882f2f53ff1425f8fc637f08759ebffde
reviewer_run: a49fb8be06b1cd8f5
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish, fresh subagent a49fb8be06b1cd8f5)

Summary by reviewer: adds two `block` entries (`ai-chat-token`, `jwt`) to `riskyPatterns` before `no-verify`; a match gives verdict `human`; owner approval does not override; plus one test and a changeset; data-only change. No Blocker.

## Major
1. Test count unexplained ("30 tests" vs one added test). Resolved: doc now says "30 tests, the new one included".
2. "five sample strings" did not line up with the five alternations plus JWT. Resolved: doc now lists seven samples by provider and asserts a reason naming an API key or JWT.
3. The `\b` rationale was misleading: a hyphen is a word boundary, so the 32-character floor does the work for `task-sk-learning`. Resolved: Plan rewritten to say so.
4. Id `ai-chat-token` also covers Slack, npm, Google and the title omits Google. Resolved: Plan names all five providers beside the id.
5. The measurement had no command, omitted `tests`, and did not say what happened to the one match. Resolved: re-measured over all scanned paths (743,654 lines), method stated, matches located.

## Nits (noted, not all changed)
Undefined project terms (sticky review comment now defined; others left, they are named repository identifiers); "(12 lines)" is accurate for two four-field objects; status wording and design-review flow (status updated); rollback and PR re-run (accepted); changeset bump level stated as patch; long regex hard to audit (accepted, provider alternation is documented in the Plan).

Verdict: GO
