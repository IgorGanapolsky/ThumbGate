---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-24-release-1-105-0-gates-and-publish.md
doc_sha256: c52fee08571a2f8d445a9f69b6ee5924f7d7cbb7c5839961d9f8fc03a251e41d
reviewer_run: a78a99ba5e48a1328
verdict: GO
blockers: 0
---

# Readiness review

The reviewer read the final text and the code. It ran nothing. It found that the code matches the document, and it confirmed every Blocker and Major in the adversarial report as resolved or stated as a limit.

**Blockers:** none. **Majors:** none.

**Nits**

1. The 1.105.0 notes did not say that Pax and Kiro now enforce the security baseline's denials, or that commands ThumbGate cannot finish reading are blocked there. *Resolved:* one sentence added to `CHANGELOG.md`.
2. An allow-once is used up, and logged as "allow", before the last step can still block the call because of a checking limit. *Accepted:* it affects only an allow-once for a command that also hit a limit. Recorded here.
3. No adapter test covers an exact allow-once, or the Kiro chat phrase from start to finish. By reading, both paths connect. *Accepted* as a test gap.

**Not verified by the reviewer:** test results, the comparison with tag `v1.104.1`, whether other protected files change, the timings, the answer to `gates off all`, the dashboard page for a Pax block, live Kiro and Pax sessions, and the workflow against the real stores. The author ran the related tests (417 passed) and compared the Kiro code with the tag. CI checks the list of protected files and runs the full suite. The document states that live sessions and the workflow are untested.

An earlier readiness run (a33fbdc1433c0bbed) on the previous text also said GO. Its one Major, that the Claude Agent SDK adapter was missing from the known gaps, led to the final text.
