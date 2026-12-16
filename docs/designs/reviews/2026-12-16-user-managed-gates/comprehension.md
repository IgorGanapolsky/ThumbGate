---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-16-user-managed-gates.md
doc_sha256: 3eca25172760b54dfb3bf41e16ddb02f21f8c4e81dc6e618b7f376266de0e61b
reviewer_run: a02d28690ee685e3d
verdict: GO
blockers: 0
---

# Comprehension review (round 2, fresh subagent)

Round 1 (reviewer run aae4ed9766baa7185, doc hash be3fef2b0bf5253a07471e908858844a85e5412268ec79c003f6122927220c53) found no Blocker and several Majors: the warn-versus-block mechanics (`earnedHardBlock`, `hardDenyKey`) were unexplained; the first-match ordering claim had no explanation; project terms (feedbackDir, tenant scope, learned gates, free-tier cap, rule-preview, self-improve, audit trail, tombstone, `shellCallerLooksLikeAgent`) were undefined; the dashboard security path was a list of names; audit event details were vague; behaviour gaps (corrupt store, restore procedure, unblock on user ids, match-everything equivalents, toolNames list) were open; the regex-slowness risk pointed at a test file. The author added a Background section, defined the terms, described the session-cookie path, defined the audit event, and covered each behaviour gap.

Round 2 (this run, fresh subagent, doc hash 3eca2517...): the reviewer paraphrased the whole design with no section it could not paraphrase, and confirmed as resolved: warn-versus-block mechanics, first-match ordering, `feedbackDir`, learned gates, `shellCallerLooksLikeAgent`, the dashboard security path, the audit event, corrupt store and restore procedure, `unblock` on `user-` ids, match-everything equivalents, the `toolNames` list, the regex-slowness risk, version context, the parked-design path, the changeset convention.

Remaining findings (one Major, rest Nits):

- Major: a `warn` rule placed at the end can be shadowed by a built-in or learned warn gate that matches first; the doc must say whether that is accepted. Resolved: the final text states the placement and lists "A user warn rule can be shadowed by an earlier built-in or learned warn gate (first match wins)" under Accepted trade-offs.
- Nits: undefined `hardDenyKey`/`tenantDataScope`/`configPath`/lesson checks/`projectForCapture`/guard-tamper list/free-tier room (resolved in the final Background section, which defines each); "tombstone" not linked in the test list (final text names `custom-gates-removed.json`); `mcp__*` wildcard ambiguity (final text: exact names only, no wildcards); reader/writer race (final text: readers take no lock, writers rename atomically); Gate Rule Builder (final text describes it).

Verdict: GO. No Blocker.
