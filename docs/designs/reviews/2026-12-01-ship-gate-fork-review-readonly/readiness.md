---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-01-ship-gate-fork-review-readonly.md
doc_sha256: b8ca3b08c2bcf138760738c56490d7237750aa1fa8fd495d53f92ba0a5e45835
reviewer_run: a7bd2cf22e0c44dde
verdict: GO
blockers: 0
---

# Implementation readiness review

Fresh egm-implementation-readiness subagent, persona agents/implementation_readiness.md, standard implementation-readiness-standard.md. Read the final doc, the adversarial report, ship-gate.yml, contributor-pr-dispatch.yml, pr-stale-sweeper.yml and config/ship-policy.json.

No Blockers, no Majors. The doc matches the merged ship-gate.yml: the new condition is at :46 (concurrency), :87 (sticky step), :159 (flag) and :173 (merge); review events carry no label so fork review runs get -fork-readonly; evaluation and test still run; contributor-pr-dispatch.yml fires on the six listed pull_request_target types and checks trustedForkAuthors (jnrahme listed). Adversarial Majors 1-3 resolved, Major 4 explicitly accepted, Nits addressed.

## Findings (all Nits, recorded, not applied to keep this review on the final text)

1. The steward re-dispatches only `routine`-labelled PRs (pr-stale-sweeper.yml:54-66); a non-routine trusted fork PR waits for a push or label change rather than "up to about an hour".
2. Concurrency prose is simplified: `-label-<run id>` and `-fork-readonly` are suppressed for Igor's control labels (do-not-merge, automerge, igor-review).
3. Dependabot-triggered runs may get write permissions from the workflow `permissions:` block depending on repository settings, so the Dependabot trade-off may never apply.
4. The follow-up (one `readonly` output plus a YAML guard test) has no issue number.

VERDICT: GO
