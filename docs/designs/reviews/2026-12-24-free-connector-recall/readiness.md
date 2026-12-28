---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-24-free-connector-recall.md
doc_sha256: 65b89c5c6ba1d0d08ed01a4d5fa01c30171a548960c45c6cabb3951e19977a3e
reviewer_run: a9b0fd297fd520bb9
verdict: GO
blockers: 0
---

# Implementation readiness review (round 3, final text)

The reviewer confirmed every adversarial Blocker (B1 checkout tail in a free recall result, B2 recall described as read-only while it writes) and all nine Majors are resolved in the doc text. It checked the design against `scripts/free-account-key.js`, `src/api/server.js`, `adapters/mcp/server-stdio.js`, `tests/free-account-key.test.js`, `tests/mcp-oauth-sso.test.js` and `public/docs/connectors.html`, and found nothing that contradicts the code. Every file the plan edits is in the Files list.

## Findings (no Blockers)

1. Major. Test (l) cannot be written as specified. `buildRecallResponse` is not exported, and `server-stdio.js` destructures `checkLimit` at require time, so patching the rate-limiter module later has no effect. Pick a route: export `buildRecallResponse` under `__test__`, or drive `callTool('recall')` with rate-limiter state or env set so `checkLimit` returns not allowed.
2. Major. State the `checkFreeAllowance` result shape in one sentence: `{ allowed: true, day }` for counted tools (also when `count: false`), `{ allowed: true }` with no `day` for stats and summary.
3. Major. Say explicitly in Phase 2 that a refused free call is not counted twice (the later `recordUsage(planKey)` runs only for allowed calls, as today).
4. Nit. Test (b) needs the server and the test in one process (existing helpers already do this).
5. Nit. Test (j): run once to confirm no `http` in free `tools/list` descriptions.
6. Nit. Phase 6 should also run `tests/package-boundary.test.js`.
7. Nit. `limit` rebuild: accept only numbers or numeric strings.
8. Nit. Test at `tests/mcp-oauth-sso.test.js` line 442 should assert not `isError` and no `http`, since query `x` may find nothing.

## Resolution

The three Majors and five Nits are implementation-level details. They are folded into the build plan (test (l) goes through an exported `__test__.buildRecallResponse`; the `checkFreeAllowance` shape and the no-double-count rule are written into the code comments and tests; `package-boundary` is added to the Phase 6 run; `limit` accepts numbers and numeric strings only; the line-442 assertion checks not `isError` and no `http`). None of them changes the design.

Verdict: GO
