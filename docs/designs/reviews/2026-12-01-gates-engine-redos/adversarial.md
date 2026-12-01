---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-01-gates-engine-redos.md
doc_sha256: 63e8fd6947101c04df1dcf9f4206d64d12e7088c9b68be71928ecb04c956289a
reviewer_run: a6e76aff7c6fff192
verdict: NO-GO
blockers: 1
---

# Adversarial review (round 1)

Fresh egm-design subagent, persona agents/design_critic.md, standard feature-spec-standard.md. Read the doc, gates-engine.js, shell-text-scan.js and its test. No shell in that session, so equivalence was traced by hand.

## Findings

1. Blocker: `jqFilterOf` was not equivalent and failed open. `JQ_START_RE = /(?:^|[\s;&|(])jq\s+/g` consumed the whitespace after a `jq`; when that attempt found no quote, the separator in front of the next `jq` was gone, so that `jq` was skipped. `command -v jq\njq '{model:"x"}' settings.json > t && mv t settings.json\njq '.model = "x"' settings.json` returned the plain third filter instead of the object-rebuilding second one, suppressing `self-protect-hooks-disable`. The test generator almost never produced `jq<ws>jq<ws>quote`.
2. Major: `PR_THREAD_CHECKPOINT_RE` was still quadratic: `[^=\s]+` accepts `;`, so every `;` in `;;;;...` is a start that runs to the end; `(gh api ` repeats are quadratic too. The "every scan is linear" claim was false.
3. Major: no equivalence or timing tests for Plan items 1-5; the generator should be widened and biased toward `jq<ws>jq`.

Verified equivalent by hand: item 2 splits, item 3, item 4, item 5, item 1 delta (only words starting with `=` that contain a second `=`), `isPlainAssignmentFilter`, `settingsPathsIn`.

Nits: dead lastIndex guard in `jqFilterOf`; module header overclaimed "exact matching behaviour"; Risks should name residual quadratic patterns.

## Resolution (re-review requested from a new subagent)

1. Lead changed to the lookbehind `/(?<=^|[\s;&|(])jq\s+/g`; both commands are fixed regression cases; generator biased with `jq `, ` jq `, `jq\n` tokens and raised to 40,000 inputs.
2. `PR_THREAD_CHECKPOINT_RE` uses the shell name class `[A-Za-z_][A-Za-z0-9_]*`; `;;;;` is linear (20,000 in under 1 ms). The two remaining quadratic shapes are measured and recorded under Accepted trade-offs, and the Goal no longer claims linear for them.
3. Timing tests for `isPrThreadCheckpointCommand`, `isProtectedBranchPush` and `isPlainHttpRead` on 50,000-character adversarial runs, plus detection tests for env-prefixed pushes and `gh pr`/`gh api` steps.
Nits: dead guard removed; header now points at the equivalence test; residual patterns named.

VERDICT: NO-GO
