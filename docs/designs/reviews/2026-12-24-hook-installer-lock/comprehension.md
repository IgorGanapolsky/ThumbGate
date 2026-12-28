---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-24-hook-installer-lock.md
doc_sha256: b8e361c714aa4e77e2ed4fe38b023541a5f129d0bbed87ee83176459ab11a01d
reviewer_run: a5654f3d74a8f5feb
verdict: GO
blockers: 0
---

# Comprehension review

The reviewer was a general-purpose subagent given the `egm-comprehension` persona and this document only. Verdict: GO, no Blocker.

## Major

1. **Goals against Risks.** "Exactly one installer at a time" has no exception, but an install over 10 minutes can lose its lock. Resolved: the goal now covers hooks that start together, and the exception is a non-goal and a risk.
2. **Second lock.** It is not said who expires `.reap`, when, or what stops the same race there. Resolved: the plan says so, and the remaining gap is a risk.
3. **Outcome of the wait.** What happens after 45 seconds is never stated. Resolved in "Taking the lock".
4. **Hidden errors.** A missing folder, no permission or a full disk looks the same as "held". Resolved: stated as intended and unchanged.
5. **No pass criterion for the proof**, and it is not said that Ubuntu runs with uutils. Resolved in step 4.

## Nit

6. "Every system" in the title against the goals; native Windows is not mentioned. Resolved: a non-goal.
7. ThumbGate's purpose, "fast path" and "channel" are undefined. Resolved in Terms and by rewording.
8. How a double install produces `runtime/rt` is not explained. Resolved.
9. Function names appear without a role; it is not said which function holds each `-d` test. Resolved in the plan.
10. "The four lock tests" are not named. Resolved in Files.
11. The rollback bullet is dense. Resolved: the new lock name removes the case.
12. `rmdir` fails silently on a folder that is not empty. No longer applies: `rmdir` is gone.
