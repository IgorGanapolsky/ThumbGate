---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-21-billing-summary-worker.md
doc_sha256: 8899a909f227f9c609567320a25d3144bd736bb31e09b4b4e3d37a9a61a9e300
reviewer_run: a095f0080da1801aa
verdict: GO
blockers: 0
---

Reviewer verdict: GO, no Blocker; "Fix Majors 1 and 2 before merge; both are small." The doc hash is the text committed in `f50820c`.

## Major

1. A 503 makes `revenue-status` print hosted "$0.00" figures, and the doc says otherwise. The `railway run` snippet calls `response.json()` and never checks `response.ok`; the 503 problem JSON is accepted as a summary (reproduced with a stub server). **Resolved:** the snippet throws on a non-2xx answer, a test runs it against a 503, and the doc is corrected (Plan step 3, Behaviour).
2. `window=today` can return yesterday after midnight: the key was time zone plus raw `now` (reproduced at 23:59:30 / 00:00:30). **Resolved:** the resolved local end date is part of the key; unit test across local midnight.
3. No cooldown after a failed child: 20 sequential calls after a failure started 20 children. **Resolved:** a failed job's windows are refused for 30 seconds; the "ledgers outgrow the child" case is listed under Risks; test added.

## Nit

- "Does not outlive the server" is too strong during synchronous parsing. **Resolved:** reworded, and the server kills its child on a normal exit.
- "Only one runs at a time" is per runner; `owner-admin.js` can run its own summary child beside it. **Resolved:** stated in the memory risk.
- "Up to 2 minutes old" understates staleness. **Resolved:** reworded in Behaviour.
- Partial checkout depth was reused for 2 minutes. **Resolved:** it now gets the short reuse time; test added.
- The Stripe read limit is per process. **Resolved:** stated in Risks.
- Restart counts disagreed (15 in the code comment, 12 in the doc). **Resolved:** a recount of the Railway log gives 15, now in both.
- `/v1/dashboard` can still block the server; the changeset was too broad. **Resolved:** the changeset now speaks of this route's callers; the dashboard stays a declared non-goal.

## Verified by the reviewer

11 of 11 worker tests; 32 of 32 child results correct from 1 KB to 20 MB with the parent idle or blocked; missing binary and early child exit reject cleanly with nothing leaked; key check, 403 and 400 paths still come before the runner; `Retry-After` is sent. Not verified by the reviewer: the production log figures, the heap-exhaustion theory (labelled unproven in the doc) and the 83 MB local reproduction.
