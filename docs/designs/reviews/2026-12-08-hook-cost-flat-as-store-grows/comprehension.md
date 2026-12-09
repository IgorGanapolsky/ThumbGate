---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-08-hook-cost-flat-as-store-grows.md
doc_sha256: 38d03ba3171fe0efe777d0959d257257c12763ab09935548bb353a84837104b6
reviewer_run: subagent:a613f554161f4de0f
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish, naive reader)

The reviewer read only the document, with no code. It could paraphrase the problem (every hook call reads whole append-only logs, so cost grows with the store), the plan (cap every read, tail reads, `when` before hashing, smaller policy window) and the risks, and said it could review the change from the text. No Blocker.

Majors it raised, left as stated limits rather than rewritten, because the doc already says each is unproven or accepted: goal 1 is conditional on `THUMBGATE_POLICY_TRAIN_MB` (said in Risks); the strict-mode inline window is 8 MiB on the audit-trail refresh and 2 MiB on the first-use bootstrap (said in Risks and the caps table); flatness is argued from caps and not proven; the Cursor and MCP paths use the same gate engine but are not timed.

VERDICT: GO
