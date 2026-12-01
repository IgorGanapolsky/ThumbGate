---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-01-gates-engine-redos.md
doc_sha256: 014ff16ea71a874486354481a796f2f57d16ae399ba184a14ce52217b586b43f
reviewer_run: a52b68f7086f87ad7
verdict: GO
blockers: 0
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

# Adversarial re-review (round 2)

New egm-design subagent, run ac55bc632b17c2db0, read doc sha256 18ab95f0dd5a556e7513e0556ea546af656979771abc9a633403aad5f5bb3d7e. Round-1 Blocker confirmed resolved (lookbehind lead, regression cases); round-1 Major 2 resolved for `;;;;`.

1. Blocker: the shell name class `[A-Za-z_][A-Za-z0-9_]*` in `PR_THREAD_CHECKPOINT_RE` missed `env a.b=1 git push`, `env 1X=2 gh pr merge 5`: env treats any `NAME=value` as an assignment and runs the push, so the review-threads gate was skipped. Resolved: class is `[^\s=;&|()]+`, still linear for `;;;;`; `env a.b=1` and `env 1X=2 A-B=x` cases added.
2. Major: no old-vs-new comparison for items 1, 2 and 4; items 3 and 4 untested; the heredoc and curl timing inputs never reached the new code. Resolved: 40,000-command comparison of `PR_THREAD_CHECKPOINT_RE` (never miss an old catch except the stated narrowings) and `SHELL_ASSIGN_RE` captures; quoted-tag heredoc and real curl timing inputs; `isNotesOnlyWrite`/`expandShellVariables` exported and tested.
Nits: N1 residual shape covers all start separators (doc updated); N2 `=`-leading words in `isProtectedBranchPush` listed as a narrowing; N3 timings are rationale only.

VERDICT: NO-GO (round 2)

# Adversarial re-review (round 3)

New egm-design subagent, run aa4392053e671c2b9, read doc sha256 4f4202873749a384d3f6617142789eaf69e2ba25a9f1bfe29533a885c97f1b7a. Round-1 and round-2 Blockers confirmed resolved.

1. Blocker: the class `[^\s=;&|()]+` still dropped `env 'a)b'=1 git push` (`)` is not a start separator, so no fallback start), a fail-open for the review-threads gate.
2. Major: the comparison test's exclusion filter was broader than the stated narrowing and hid that case.
3. Nit: whether `env ==x git push` runs was unverified. Checked: GNU `env ==x echo RAN` prints `RAN`, so `=`-leading words are real assignments after `env`.
4. Nit (pre-existing): `isProtectedBranchPush` has no env/sudo prefix handling.

## Resolution: design narrowed (third round still found a Blocker)

`PR_THREAD_CHECKPOINT_RE` is reverted to the original `(?:\S+=\S*\s+)*` and left out of this change; its quadratic cases and open alert are recorded under Accepted trade-offs with the deferred split-then-anchored rewrite. The comparison test with the exclusion filter is removed; the env detection cases (including `env 'a)b'=1 ==x git push`) stay as tests of the unchanged regex. Nit 4 recorded under Accepted trade-offs as a follow-up.

VERDICT: NO-GO (round 3)

# Adversarial re-review (round 4, narrowed design): GO

New egm-design subagent, run a52b68f7086f87ad7, read doc sha256 014ff16ea71a874486354481a796f2f57d16ae399ba184a14ce52217b586b43f (the front matter records this final run). All earlier Blockers and Majors confirmed resolved; `PR_THREAD_CHECKPOINT_RE` confirmed reverted; no gate decision change beyond the stated narrowings and no fail-open found; items 1-7 traced equivalent and linear.

1. Major (not a regression): `PY_RM_LIST`'s `(?:\/\S*\/)?rm` prefix is still quadratic and was not listed. Resolved: listed under Accepted trade-offs with the follow-up.
2. Nit: no old-vs-new comparison for items 1, 2, 5 (traced equivalent by hand). Recorded.
3. Nit: wording at "both functions are now exported" and the `SHELL_ASSIGN_RE` match start. Resolved.
4. Nit: curl timing input does not hit the old worst case. Recorded (new code is linear either way).

VERDICT: GO
