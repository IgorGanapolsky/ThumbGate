---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-29-hosted-capture-feedback-additive.md
doc_sha256: 2e54606ca3f7a056353aae2df8d46a9f6a30e71e6a661132f58a14aa6562f339
reviewer_run: a1d79baf42c87da25
verdict: GO
blockers: 0
---
Blockers: none. Majors: (1) "repeat" is defined inconsistently between Terms, Plan step 1 and Detailed step 2 (similar vs identical match); (2) rollback and local/hosted coexistence are not lossless (counts in memory-repeats.jsonl vanish when the flag is unset; local capture does not read the ledger); (3) the additive argument rests on unshown claims (vector upsert keying, promotion only appends, upsertLesson null return); (4) promotion idempotency past the threshold is unclear; (5) the probe go/no-go is undefined. Nits: undefined terms, 60-odd vs 67 readers, similar.match not introduced, race paragraph hand-wavy, ledger strength unread, dropped mergedFeedbackIds/longer content not called out. Status: not yet resolved; the doc was not revised after review.
VERDICT: GO
