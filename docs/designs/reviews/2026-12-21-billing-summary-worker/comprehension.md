---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-21-billing-summary-worker.md
doc_sha256: 8899a909f227f9c609567320a25d3144bd736bb31e09b4b4e3d37a9a61a9e300
reviewer_run: aa8cd1b5f7728bf59
verdict: GO
blockers: 0
---

Reviewer verdict: GO. "An engineer new to this could restate the problem, plan and trade-offs. No section defeated paraphrase." The doc hash is the text committed in `f50820c`.

## Major

1. The goal says no callers can freeze the server, but tenant-scoped callers use the old path. **Resolved:** the goal says "hosted" and explains that the route's two static keys never run in a tenant scope.
2. Incomplete results lasted 15 seconds while `Retry-After` is 30, so a compliant retry could miss the cache. **Resolved:** the short reuse time is 60 seconds.
3. The text described two different fallbacks for the calling script. **Resolved:** Problem and Behaviour now name the `railway run` per-window step and the local fallback.
4. Plan step 4 edits two ratchet tests that the detailed plan neither edited nor ran. **Resolved:** both are in detailed steps 3 and 4.

## Nit

- 12 restarts against a limit of 10: **resolved** (the recounted 15 restarts were spread over six deployments, at most 3 on one).
- `window=all` was not defined: **resolved** (the three windows are listed).
- Production heap limit not given; the server's 1 GB baseline against 4.5 GB peaks: left. The limit was not read from production, and the peaks came from the work that moves out.
- Undefined project terms (funnel ledger, telemetry tail, reconciliation, `runtimePresence`, `intakeQueue`); PR #6769 has no link: left, they are the names in the code.
- Exports not named: **resolved**.
- "After deploy" did not say how or who: **resolved** (detailed step 5).
