---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-08-hook-cost-flat-as-store-grows.md
doc_sha256: c65d622a85e45e6afc82e9162c11bf8f453621272eb1dddbfe4ed3aadfbca178
reviewer_run: subagent:add3580cb7829e237
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic), round 4

The reviewer read the doc at commit 083cff7 and the code it describes. Verdict GO, no Blocker. Three earlier rounds (reviewers a6895451d3612090b, a0e99b559d257cfea, ae5abed2ca13634fd) returned NO-GO and their blockers were fixed before this one: the on-disk executable-hash cache (a bypass surface) was removed in favour of checking `when` first; `THUMBGATE_POLICY_TRAIN_MB` now also overrides the small hook-path windows and the entry cap; the matchGate reorder has a test; the window cap now counts the probe byte.

Verified by the reviewer: the `matchGate` reorder is verdict-neutral (the same `checkWhenClause` runs at the callers that pass constraints; callers without constraints keep hash-first); no call denied before is allowed now through it. The strict-mode learned-policy change, eviction by volume, empty-on-error reads, the 1 MiB memory-log miss and the unproven 11 GB flatness are named and accepted in the doc.

Majors raised in this round and the action taken (all in the final doc or code):
1. recordDecisionOutcome now matches its evaluation only in the newest 16 MiB: named in the doc (record gets null fields, no verdict effect).
2. audit-trail strict detection duplicated the posture check: now uses isStrictEnforcement.
3. Strict-mode hook cost is neither timed nor tested: stated as unproven in the doc.
4. The hard-block floor was described too narrowly, and the claim that it uses the learned score was wrong: both corrected.

VERDICT: GO
