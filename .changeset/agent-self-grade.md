---
"thumbgate": patch
---

Your agent grades its own turns from evidence and ThumbGate turns misses into enforced rules.

The shipped plugin `Stop` hook (`hooks/hooks.json`) now runs `thumbgate self-grade` (`scripts/self-grade.js`) alongside `claim-stop-check`. It inspects objective turn evidence — gate block hits, unrecovered non-zero shell command exits, unverified completion/state/deploy claims, and (when present from PR #7016) `scripts/permission-ask-grader.js` permission asks — and records `actor: agent`, `reviewOrigin: automated` thumbs with `whatWentWrong`/`whatToChange` and the offending command so repeated misses can become enforced gates. Human thumb counts stay untouched. Disable with `THUMBGATE_SELF_GRADE=0`.
