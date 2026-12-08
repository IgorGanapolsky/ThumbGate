---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-08-checkout-follow-up.md
doc_sha256: ab4b0a208a5078142c1bf056e6d65ded68ef5ae8ec7a4a4a26655d581291c600
reviewer_run: a928946526dc1efa1
verdict: GO
blockers: 0
---
Static review of the final doc against the code. Doc and code agree on exports, readJsonl behavior, time fields, status rule, latest-paid map, 1000 ms skew, the invariant checkoutClicks = paid + tooRecentToJudge + needFollowUp, hours fallback, files read, output fields, 8 tests, package.json entries. All Majors from the adversarial round are addressed.

Blocker: none. Major: none.
Nit: (1) bot skip untested (only isExternal:false is). (2) argument parsing edge cases undocumented (`--dir --json`). (3) sanitizing of source and key applies to JSON output too. (4) numeric strings and epoch seconds unparsed. (5) order time field names reused from clicks, unverified (safe direction). (6) step 4 checks only the empty directory. (7) single phase not stated.
Resolution: nits accepted, no design change; they do not affect the implementer's decisions.
