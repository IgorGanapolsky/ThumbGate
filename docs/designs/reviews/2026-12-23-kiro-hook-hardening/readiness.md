---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-23-kiro-hook-hardening.md
doc_sha256: fca2c8b820f227dc3b3faf9e1023784129f59a29c719191089ad72d495c45264
reviewer_run: ad08d3f54233cc9d0
verdict: GO
blockers: 0
---

Reviewer read the final doc, the adversarial report and the named code, read-only. It found all six adversarial Majors resolved, and the code matching the Plan. Two earlier readiness rounds this day were also GO, each with Majors that changed the text (run af1aea05e4ee0e165: a wrong trade-off about an explicit directory, a live check that could not catch a silent global gate, and the unstated `ask` behaviour; run ae438cd2c7a5be733: a wrong statement of what a baseline error does). Findings, summarised from this round's report, with how each is handled:

**Major**

1. Blocking a relaxing `ask` rests on behaviour this checkout does not have: `verdictToPax` here blocks only `deny` or `block`. The claim holds for PR 6909, which the reviewer could not see and the author checked at its head c6f6fc5: it changes `scripts/pax-hook-gate.js` so that an `ask` from `tg-sec-agent-self-unblock` or `tg-sec-guard-tamper` is blocked for Pax and Kiro. No change to this design. The step 5 test covers it after the merge.

**Nit**

1. Step 5 comes before the last live check in step 4: the whole live run uses the build after the merge, as the PR staying a draft until 6909 is merged already requires.
2. and 3. Live check 3 and step 5 could name the setup command, log path, line to change and test commands more exactly: left to the implementer.
4. The README stated only the first-seen rule: a sentence on the gap before the first prompt was added to it.
5. With both a data scope and an explicit directory, the session record is still written under `~/.thumbgate/kiro/sessions`: left as is.
