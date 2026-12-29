---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-29-hosted-capture-feedback-additive.md
doc_sha256: 2e54606ca3f7a056353aae2df8d46a9f6a30e71e6a661132f58a14aa6562f339
reviewer_run: a82539f390568b128
verdict: NO-GO
blockers: 3
---
Short answer: the "additive" claim is not honest as written. The design fixes mergeIntoExisting and misses other in-place writes on the hosted capture path.
Blockers: B1 voteOnLesson (scripts/verified-lessons.js:96-205, called from feedback-loop.js:1797-1807 when lessonId/lessonKey is passed; hosted spec keeps those fields, src/api/server.js:1600) rewrites memory-log.jsonl and can demote an earlier lesson. B2 the lesson graph (scripts/lesson-graph.js:553-555 duplicate_count UPDATE, closeNodeValidity 240-272, upsertNode ON CONFLICT UPDATE 185) mutates earlier nodes; when a graph DB exists graphOwnsIdentity skips the ledger branch (feedback-loop.js:2458-2460). B3 the byte-prefix invariant test cannot cover SQLite, the graph DB or the vector store, nor lessonId, graph or similar-match cases.
Majors: M1 similar-but-distinct repeats stop accumulating toward promotion (ledger line only for identical). M2 "hosted" has two definitions (callOptions.hosted vs tenantDataScope()); an unauthenticated tools/list could show the additive label while a non-tenant call merges. M3 skipping the lessons UPDATE loses importance/strength nobody reads; upsertLesson takes no options argument. M4 derived-data list is wrong: marker is write-once; diversity file, risk model, intervention policy, auto-promote state and brand-rule candidates are overwritten each capture. M5 lastUpdated/mergedFeedbackIds stop updating, so staleness and rotation (isLessonStale, lesson-rotation autoArchive) see repeated lessons as stale. M6 rollback loses counts unless the ledger is read whenever it exists.
Nits: ledger path must sit under the tenant feedback dir; countRepeats is O(n); negative captures also run autoPromote.promote (gate creation); size estimate under 120 lines will not hold.
Status: unresolved. Outcome: the doc is not stamped.
VERDICT: NO-GO
