---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-09-outbound-thumb-and-agent-satisfy.md
doc_sha256: 4921df1138d1d4a9f53bf44839b9027f09ce4f171d9efb757b142d5a32e388cf
reviewer_run: ad4c653b577fa0758
verdict: GO
blockers: 0
---

First round (run a68cfbf2995652c32, NO-GO, 2 Blockers): B1, the Satisfy line would be shown for human-granted conditions; B2, the read-only null key would loosen checks already learned. Both were fixed in the doc and code: an explicit allowlist `AGENT_SATISFIABLE` (outbound_send_evidence, pr_threads_checked) with a test that pr_create, pr_merge and egress gates never get a satisfy command; and the null key now applies only to `outboundAnchor: none`, so other thumbs keep their key. Also fixed: `gh api graphql` is a read, and commit message, code comment and error message are not about a send.

Re-review (this report), GO with no Blocker. The reviewer could not read the branches (no shell), so code claims are unverified by it. Its Majors and how they were handled:

1. Keyword-only match strips the key of a non-send thumb: recorded under Accepted trade-offs (the old key is the wrong action; the person is told it is advice only).
2. `isOutboundCall` too broad: `gh api graphql` excluded; turn-bounded window is a recorded follow-up.
3. Agents can self-satisfy and proof content is unchecked: recorded; the two conditions are agent-asserted facts and the satisfy path already existed in the gate message; binding evidence to content is a follow-up.
4. Stale cross-project fallback: recorded; both keys are printed; a freshness bound is a follow-up.
5. Learned holds: they have no `unless`, so never get the line; `agentCanClear` for the Satisfy line is derived only from `approveHint`'s allowlist.
6. Existing wrong blocks remain: recorded as a separate, measured change.
