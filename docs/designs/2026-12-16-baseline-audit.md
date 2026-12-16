# Record when the security baseline changes a gate decision

## Problem

An operator looking up a denied request to unblock a rule can see only an engine allow in the export. The engine logged its decision before the security baseline denied the request. PR #6479 started a fix in cea479450. This review covers that existing work and the corrections below before integration.

A changed JSON string alone is insufficient evidence. A baseline warning can add context to an existing engine ask without changing the decision. Also, a person can subsequently allow an eligible call. A baseline event must be identifiable as an intermediate policy decision even when it is the only available record.

## Plan

Append one event for each invocation of the baseline that replaces a different decision with deny or ask. Use the existing audit writer, the source `security-baseline`, and a fixed message naming the stage and explaining that a person may still override eligible decisions. An engine deny stands. A baseline ask over an engine ask, an extra warning, an unchanged verdict and an allow add no event. An engine ask escalated to deny does add one.

An operator can filter the exported JSON records by source, gate, tool and session. The CLI itself selects only verdict, time window and count. A deny followed by a browser approval is consistent with an allowed final action. The existing browser override writer owns that later event. Consumers must use the returned hook output to establish the effective permission. Row order, repeated commands and session ID alone cannot uniquely identify the final result of a concurrent call.

## Detailed implementation plan

1. Preserve `applyBaseline` in `scripts/security-baseline.js` and the existing order in `scripts/gate-check-core.js`. Both full evaluation and the timeout path call `withBaseline`. When the output changes, compare its permission decision with the engine decision inside the audit helper. Parse the existing gate prefix at the start of the reason, accepting only bounded identifier characters. For example, `[GATE:tg-sec-agent-self-unblock]` yields `tg-sec-agent-self-unblock`. Without a valid prefix use a null gate ID and retain the stage decision. Malformed output with no identifiable decision yields no event.
2. Pass the existing tool name, project directory and the session aliases `session_id`, `sessionId` and `conversation_id` (including the timeout path) to `recordAuditEvent` in `scripts/audit-trail.js`. Omit the entire tool input, including commands, and never copy permission reasons into event messages. The writer receives no payload to redact, even when the redactor fails. Retain ordinary session, project and tool metadata under the existing trust assumptions. No cross-call identifier is introduced. The writer handles sandbox suppression, project scoping and chain hashes. Keep logging best effort, with all audit parsing and writes guarded so a writer exception leaves the response intact.
3. Strict mode can elevate a warning to a prompt after the baseline. That elevation contributes no baseline event. Preserve this behavior and the final call to `scripts/admin-override.js`. Do not introduce another evaluation, change approval eligibility or consume a second allowance. Read the source and stage message together. If the full evaluator finishes after the timeout path wins, both evaluations may leave stage evidence. This change offers no exactly-once guarantee per external request.
4. In `scripts/audit-trail.js`, recognize this exact source as intermediate. Try to acquire the normal append lock once for such rows. If it is busy or unavailable, skip this additional event without spinning, removing another writer’s lock or appending unlocked. Keep the existing chaining algorithm on success. Skip synchronous retraining and compaction for this source. All other writers keep their former retry and recovery logic. Exclude these stage rows from `evaluateSelfHealTrigger` and from training labels in `scripts/intervention-policy.js` so concurrent or overridden denies cannot independently cause repair or teach a contradictory decision. Exclude this source from both the denial count and total in `tuneCacheThreshold`. Descriptive counts remain counts of events.
5. In an isolated project, exercise deny, ask, an unchanged allow, a warning over an existing ask, an unchanged ask, an ask escalated to deny, the conversation ID on timeout, a subsequent browser allowance and an audit write error. Verify event counts, gate ID and session. Force the redactor to throw while submitting a synthetic marker in the input and reason. Check the exported baseline row for absence of that marker. Exercise a held lock, checking its contents and the absence of unlocked writes. Confirm intermediate denies do not count toward self-heal or training while ordinary denies still count. Confirm that stage events cannot change cache recommendations at the 5% and 20% boundaries. Check the actual hash chain, requiring a readable, non-empty chained file and zero errors. Run the security baseline, audit trail, hash chain, override and timeout regressions. Neither a missing verifier nor an empty file counts as success.

## Alternatives

Rewriting the engine row would invalidate the hash chain and remove evidence of the original decision. Recording only the final response would hide the policy decision behind a legitimate approval. A shared correlation ID across engine, browser and timeout records would help reconstruct entire calls but would change multiple writers and readers. Keep that work separate.

## Accepted trade-offs

Each relevant replacement attempts one synchronous local append. Metadata lookups and disk I/O can add latency even to a timeout response. The usual writer may spin for about three seconds, remove stale locks or append without a lock. The extra stage event takes none of those fallback paths. Lock contention, a full disk or a damaged directory can leave a gap. Existing lock recovery by other writers can still affect the chain. Existing engine or browser logging may independently omit rows. No history is rewritten or backfilled. Reverting this change stops new baseline events and leaves existing rows verifiable.

## Files

The PR edits `scripts/gate-check-core.js`, `scripts/audit-trail.js`, `scripts/intervention-policy.js`, `tests/gate-check-baseline-audit.test.js` and the test command in `package.json`. The other source modules above are read-only references.

- `docs/designs/2026-12-16-baseline-audit.md`
- `docs/designs/reviews/2026-12-16-baseline-audit/concepts_brief.md`
- `docs/designs/reviews/2026-12-16-baseline-audit/comprehension.md`
- `docs/designs/reviews/2026-12-16-baseline-audit/adversarial.md`
- `docs/designs/reviews/2026-12-16-baseline-audit/readiness.md`

<!-- design-review
verdict: GO
doc_sha256: 9160ed756b0a6858a227729672c6a12d0bfb81a88c52f8e7a73c098647c1e961
author_run: codex-pr-ownership-20261216T060949
stamped_at: 2026-12-16T06:18:35Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-16-baseline-audit/comprehension.md
report_sha256 comprehension: e0f85d942b53a87d7870f6bbed477594f4b7199247e5353a9e2db6e6aa2f583a
review adversarial: docs/designs/reviews/2026-12-16-baseline-audit/adversarial.md
report_sha256 adversarial: 55263f9e0ecd476bae729a0b7756b25e49c74286e1548a7a403319ec3c6c6340
review readiness: docs/designs/reviews/2026-12-16-baseline-audit/readiness.md
report_sha256 readiness: 6af0cae94d9ac9541b43b9a8e76f90f4712711c2ea5176281c108ffd31bf8097
-->
