---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-23-session-plan-link.md
doc_sha256: 1f945dd4f1014ca1196407558dbbbc3ae5088e5472ebe7714e3370f09bd683f3
reviewer_run: a60ca59046539e50b
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish, doc only)

The reviewer could paraphrase every section: a sign-in opens a plan only after the account links the plan's key once, every surface reads that link, and guest purchases get one key each. Blockers: none.

Majors and resolutions in the later text:
1. Machine tokens after a key is replaced were described two ways. Resolved: a token now carries the hash of the key it was approved with, and one paragraph covers tokens approved by an account, by a key alone, by the owner and by teammates.
2. Teammates and the check on `/v1/team/*`. Resolved: teammates who joined from a free sign-in name no customer and are not checked.
3. A linked plan whose key is cancelled or used up. Resolved: the link has no effect until that key is usable again; the missing remove button is an accepted trade-off.
4. What happens when a link request fails. Resolved: 409 with a reason, no cookie, the session stays.
5. The connector's use of plan level and credits without a link. Resolved: named as the one exception in the Overview, with the credits.
6. Existing guest purchases. Resolved: found by order id before any name is used.
7. "Activation marks" undefined. Resolved: explained in the section, limits under Not goals.

Nits taken: "approved machine" instead of "linked machine", a Terms paragraph, the rollout effect on key-only sessions and approved machines, the policy file named. Verdict: GO.
