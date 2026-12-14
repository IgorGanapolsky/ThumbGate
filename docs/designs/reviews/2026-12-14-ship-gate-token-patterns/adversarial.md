---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-14-ship-gate-token-patterns.md
doc_sha256: e534ec1bc0128d2715a3f934f3df5de882f2f53ff1425f8fc637f08759ebffde
reviewer_run: aa719e57ba45ab569
verdict: GO
blockers: 0
---

# Adversarial design review (Goldfish, fresh subagent aa719e57ba45ab569)

Scope read by reviewer: persona, feature-spec standard, the doc, config/ship-policy.json, scripts/ship-policy.js, tests/ship-policy.test.js. It did not read the workflow YAML and ran no code. JSON validity, doubled backslashes, the 30-test count, and "approval cannot override a secret" (`hardBlock`, scripts/ship-policy.js:220-222) were confirmed. The block message does not echo matched text.

## Blocker
None.

## Major
1. `human` does not guarantee a person sees it; the agent may merge `needs-igor`-style PRs, and the gate is detective (the key is already pushed). Resolved: Accepted trade-offs now says so, requires rotation or fixture confirmation before an agent merges, and notes the runtime gate is the preventive layer.
2. The "no new holds" measurement missed tests/**, public/** and root files. Resolved: re-measured over every scanned path (743,654 lines). Result: 14 `ai-chat-token` matches, almost all test fixtures, and 1 `jwt` match; the doc now says such PRs will be held and the cost.
3. Missing `patch` (large or binary diffs) and added lines beginning `++` bypass the scan; the Goal overstates. Resolved: both listed under Accepted trade-offs with a follow-up; the Goal is scoped to the scanned lines.

## Nits
4. Negative test passes because of the 32-character floor, not `\b`. Resolved: prose and test reworded, `disk-image` added.
5. Coverage gaps in the test (no AIza, no legacy sk-, no message assert). Resolved: added both samples and a message assertion.
6. Real formats missed (Slack xapp-/xoxe-, github_pat_, hf_, Stripe rk_/whsec_, unsigned JWT, glued tokens). Resolved: listed as accepted coverage limits.
7. JWT pattern quadratic backtracking. Resolved: each segment capped at {10,2048}.
8. Concatenation rationale: the gate skips the test file via `scanExcludePaths`; concatenation protects against GitHub secret scanning. Resolved: doc says so.
9. Process: status should not read "proposed"; the PR is itself `human` because the config path is in human-review paths. Resolved: both stated.

Verdict: GO
