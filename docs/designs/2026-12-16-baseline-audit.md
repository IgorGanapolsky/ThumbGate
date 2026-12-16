# Record when the security baseline changes a gate decision

## Problem

An operator looking up a denied request to unblock a rule can see only an engine allow in the export. The engine logged its decision before the security baseline denied the request. PR #6479 started a fix in cea479450. This review covers that existing work and the corrections below before integration.

A changed JSON string alone is insufficient evidence. A baseline warning can add context to an existing engine ask without changing the decision. Also, a person can subsequently allow an eligible call. A baseline event must be identifiable as an intermediate policy decision even when it is the only available record.

## Plan

Append one event for each invocation of the baseline that replaces a different decision with deny or ask. Use the existing audit writer, the source `security-baseline`, and a fixed message naming the stage and explaining that a person may still override eligible decisions. An engine deny stands. A baseline ask over an engine ask, an extra warning, an unchanged verdict and an allow add no event. An engine ask escalated to deny does add one.

The operator can filter the audit export by source, gate, tool and session. A deny followed by a browser approval is consistent with an allowed final action. The existing browser override writer owns that later event. Consumers must use the returned hook output to establish the effective permission. Row order, repeated commands and session ID alone cannot uniquely identify the final result of a concurrent call.

## Detailed implementation plan

1. Preserve `applyBaseline` in `scripts/security-baseline.js` and the existing order in `scripts/gate-check-core.js`. Both full evaluation and the timeout path call `withBaseline`. When the output changes, compare its permission decision with the engine decision inside the audit helper. Parse the existing gate prefix at the start of the reason, accepting only bounded identifier characters. Missing or malformed metadata must never affect the returned output.
2. Pass the existing tool name, project directory and session aliases to `recordAuditEvent` in `scripts/audit-trail.js`. Keep the shell command when supplied as a string through the writer's existing redaction and length limits. Omit arbitrary nested payloads and raw permission reasons. The writer handles sandbox suppression, project scoping and chain hashes. Keep logging best effort, with all audit parsing and writes guarded so a writer exception leaves the response intact.
3. Preserve strict warning handling and the final call to `scripts/admin-override.js`. Do not introduce another evaluation, change approval eligibility or consume a second allowance. Read the source and stage message together. If the full evaluator finishes after the budget path wins, both evaluations may leave stage evidence. This change offers no exactly-once guarantee per external request.
4. In an isolated project, exercise deny, ask, an unchanged allow, a warning over an existing ask, a subsequent browser allowance and an audit write error. Verify event counts, gate ID, session and redaction. Check the actual hash chain, requiring a readable, non-empty chained file and zero errors. Run the security baseline, audit trail, hash chain, override and timeout regressions. Neither a missing verifier nor an empty file counts as success.

## Alternatives

Rewriting the engine row would invalidate the hash chain and remove evidence of the original decision. Recording only the final response would hide the policy decision behind a legitimate approval. A shared correlation ID across engine, browser and timeout records would help reconstruct entire calls but would change multiple writers and readers. Keep that work separate.

## Accepted trade-offs

Each relevant replacement adds one synchronous local write. A full disk or damaged audit directory can leave a gap. Existing engine or browser logging may independently omit rows. No history is rewritten or backfilled. Reverting this change stops new baseline events and leaves existing rows verifiable.

## Files

The PR edits `scripts/gate-check-core.js`, `tests/gate-check-baseline-audit.test.js` and the test command in `package.json`. The other source modules above are read-only references.

- `docs/designs/2026-12-16-baseline-audit.md`
- `docs/designs/reviews/2026-12-16-baseline-audit/concepts_brief.md`
- `docs/designs/reviews/2026-12-16-baseline-audit/comprehension.md`
- `docs/designs/reviews/2026-12-16-baseline-audit/adversarial.md`
- `docs/designs/reviews/2026-12-16-baseline-audit/readiness.md`
