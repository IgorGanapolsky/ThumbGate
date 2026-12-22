---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-22-signed-pro-keys-phase1.md
doc_sha256: f34f50fcfa07c9edf3928704dd1b61ae51e7d87211ff13707627979904e661af
reviewer_run: a4b73a9d015033abc
verdict: GO
blockers: 0
---

# Comprehension review (revision 3)

Scope: the reviewer read only the design doc and the persona file.

## What the reviewer understood

New subscription keys (trial keys included) are minted as `tg_s_` plus 32 hex ("marker keys"). A marker key is never Pro by shape; it is Pro only while the local license file holds a valid, unexpired signed token bound to that key. A new route, `POST /v1/license/refresh`, issues a 7-day token while the key is active and paid and answers 401 once the key is disabled. The client renews in the background when under 4 days remain. Legacy keys, old clients and enforcement (phase 2) stay unchanged, and nothing changes in production until the owner sets the signing key on the server. Local Pro is decided in several places (`isPaidPro`, the dashboard launchers, `defaultExempt`) and all must be patched.

## Findings

Blockers: none. The reviewer could paraphrase every section and the parts connect.

Majors:
1. The status header is self-contradictory and does not say what a reviewer is expected to do or where earlier rounds are recorded.
2. The Files section says `provisionApiKey` changes "including the reuse path", while the Plan says the reuse path is unchanged.
3. Rollout step 1 says the route returns "503 or 403" without saying which case a test exercises.
4. The Pro-ending timing is worded loosely (within 7 days, up to 7 days after the last renewal); the worst case from the moment of cancel should be one sentence.
5. Project-specific names are used without definition: the Entire review finding, the `tg_op_`, `tg_creator_`, `tg_ent_`, `tg_pro_` special cases, the Team trial and `trial_period_days`, `withKeyStoreLock`, and line-number references that will drift.
6. "Counted token" and "enforcement" are used before they are defined in Terms.
7. The client verification section is dense; a decision table by key location and type would help.

Nits: the header line is a run-on; line 25 is one very long sentence; units are mixed between seconds and days; "Goldfish", "Elephant" and "stamp" are only partly explained; "honest path" is jargon; the `cloud-setup.js` change is listed under the workaround and could be missed; the reason for the PR split is not given; the "0 paying customers" claim has no date; the Files list is unordered.

## Verdict

GO. No Blockers. The reviewer asked for Majors 1 to 3 to be fixed before stamping because they are plain contradictions. (Revision 4 fixes the status header, the reuse-path contradiction in Files, the rollout step 1 expectation and the worst-case timing sentence.)
