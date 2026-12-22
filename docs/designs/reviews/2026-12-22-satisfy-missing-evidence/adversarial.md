---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-22-satisfy-missing-evidence.md
doc_sha256: 87a1b56a1afe75e29be18138811afaa686959cb77546552efb61c43f4c54f445
reviewer_run: a3ad9d4d1009fecf0
verdict: GO
blockers: 0
---

# Design critic review (revision 1)

A read-only review of the doc against the gates engine, the satisfy module, the MCP server, the default gates config, the REST route and the tests. The reviewer ran no tests. Resolutions below are the author's, made in revision 2 and the code commit beside it.

## Blockers

None found.

## Majors

1. The 1 MB wording and its tests are not in the tree, so an agent with a 2 MB proof file is told only "not found or invalid". Resolved: the message takes the limit from `EVIDENCE_FILE_MAX_BYTES`; tests cover empty and oversized files; the evidence record's counts were refreshed.
2. The config-failure rationale omits that the hook's gate evaluator passes the call through on a load error (`evaluateGatesInner` and the async version). The reviewer did not trace whether an outer floor still catches this send. Resolved: the doc states the pass-through as existing behavior outside this change, and the Problem no longer says "never".
3. The new dependency is wider than "the gates config": a malformed learned-gates file throws and would break satisfy for ordinary free-text conditions, while an unparseable `extra-gates.json` only warns and drops its gates. Resolved: the check now returns null when loading throws, with a test using a malformed primary config; the owner-file case is described in the doc. The learned-gates file has no test of its own here.
4. "The same loader the hook uses" does not load the same gate set, because the hook also picks a harness file per tool call. Resolved: that wording is gone and the gap is an accepted trade-off. No shipped harness has an evidence-file gate.
5. The MCP `cwd` argument is not in the tool schema, `evidence` is described only as "Evidence text", and a folder outside the server's root throws. Resolved by recording: `cwd` is an accepted trade-off and the schema wording is a named follow-up under Alternatives.

## Nits

6. Wrong condition names still get `satisfied: true`. Added as a non-goal.
7. "Records nothing" is only partly tested, and `satisfyGate`'s refusal had no test. Resolved: tests added for the override record and `satisfyGate`.
8. The folder fallback is incomplete in the table. Resolved.
9. The list of fingerprint failures is incomplete. Resolved: long text, line breaks and unreadable files added.
10. The REST trade-off rests on an unsupported assumption; a local server shares the caller's disk. Resolved: reworded for hosted and local servers and left as a follow-up. No separate issue is filed yet.

## Claims the reviewer confirmed

The 5-minute expiry and 1 MB limit; `outbound-message-as-user` as the only shipped evidence-file gate; break-glass and non-string ids left to `satisfyCondition`; one options object per caller; the MCP refusal returning before lesson verification; the hook re-fingerprinting the file; an earlier satisfy surviving a refused attempt; the test registration and changeset.

## Verdict

GO: no Blocker, 5 Major, 5 Nit. The reviewer asked for the Majors to be resolved before merge.
