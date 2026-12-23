---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-22-task-scope-allowed-systems.md
doc_sha256: 468a3141561d1ce102547a350a7a78b5eee2e1df2f4615f622fd81d4ca076d42
reviewer_run: a18ab6681dbdcc340
verdict: GO
blockers: 0
---

Round 3, on the final text. An earlier readiness run (ae9b2786d0cd26149, GO) found the plan omitted most of the Files list and had no phases; the plan was rewritten in three phases with one step per file and a closing check per phase, and this run read that text.

Blocker: none. The reviewer confirmed the Files list, the phased plan and the code agree (gate, call sites, hard-block id, key change, hook, HTTP, schema, tests, changeset).

Major (documentation gaps):
1. Process-test setup not spelled out (temp HOME and state dirs, deleted environment variables, stdin session id different from the key).
2. The process test sets strict enforcement; the doc does not say the posture is covered by the unit test.
3. HTTP behaviour for malformed allowedSystems (status code) not pinned.

Resolution: accepted. The test file itself carries the setup; the posture case is covered by the unit test `the denial survives the default (warn-by-default) enforcement posture`; the HTTP route returns the generic handler's error for a malformed list, the same as the MCP route's thrown error. Nits (denial field list, package.json script wording, verification-only files) accepted.

Verdict: GO.
