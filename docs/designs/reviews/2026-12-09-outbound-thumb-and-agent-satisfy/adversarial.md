---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-09-outbound-thumb-and-agent-satisfy.md
doc_sha256: 05c898546827a6a7f17c0093487f17f408f3aa18c5adc074903272be601510bb
reviewer_run: a7dc6bf27470c7656
verdict: GO
blockers: 0
---

Round 3, GO with no Blocker; it read the implementation. Earlier round (run a1549d18b3e8fa8b8) was NO-GO on one Blocker: send-ish words on a non-read call such as a force push dropped that call's key. That was fixed before this round by keeping any risky call's own key (`actedIsRisky`).

Majors in this round and how they were handled in code and in the final doc:
1. A chained send keyed on its first read: fixed. `sendPartOf` returns the sending part and that part is stored as `failedCommand` (test added).
2. Re-anchoring loosened keys for writes outside the risky list: the list now includes `git commit|tag`, `gh pr merge|close`, `gh release create`, `gh workflow run`, `docker push` and deploys; the doc states the rule.
3. The risky regex matched quoted text in reads: it now runs on the command with quotes removed and never for a read (test added).
4. False negatives in `isOutboundCall`: backslash-newline continuations are joined; `-fbody=x` forms match; the graphql exclusion is now `gh api graphql` only. Known limits (heredoc apostrophes, webhook posts) are in the doc.

Nits recorded: the hosted-mode caveat and the incident-after-last-user-message caveat are in the Glossary; chat and MCP posts staying advice only is under Goals.
