---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-22-task-scope-allowed-systems.md
doc_sha256: 761645810e04fc93a62cf77afbd0d4d79517c617e1ead78701ce1d6bca657fba
reviewer_run: acadd64936e4efdae
verdict: GO
blockers: 0
---

This is the second readiness round; an earlier round (a different subagent, on an earlier text) found two Majors that were fixed in the doc and code before this one ran on the final text.

Prior Major 1, malformed input silently meaning no limit: resolved. The doc says a non-array, null, or an array with a blank entry is an error; `sanitizeSystemList` matches; the malformed-input test covers 'Slack', null, [' '], ['Slack',''] and {}.

Prior Major 2, scope-persistence edges: resolved in text and code. The list is copied from stored state whenever the field is undefined, whatever the new taskId and even for an expired lease; `[]` removes it; `clear` returns before sanitising.

Doc against code: gate steps 1-5 match; both call sites sit after the local-only gate and before the stateful-helper-bypass gate and use `recordStructuralGateBlock`; the `__` cut agrees between list and gate; the count of eight tests is correct; the MCP server passes the field and the schema has it.

Blocker: none. Major: none.

Nits (not addressed in the doc; they would change the reviewed text): tests do not cover a changed taskId, an expired lease on re-declare, or clear with a malformed field; the schema text implies but does not say "MCP only"; the Files line's "step 5" could be read as the gate steps; `mcp____x` is treated as built-in; a throw leaves stored scope unchanged.

Verdict: GO
