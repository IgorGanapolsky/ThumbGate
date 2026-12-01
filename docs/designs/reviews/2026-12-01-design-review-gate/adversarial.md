---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-01-design-review-gate.md
doc_sha256: b17bb3ccd735fc33ba30f0583a27fe070d3ec987f0b2088d054ddf37b09a9910
reviewer_run: subagent:c54db5608d702c4b
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic)

Persona `vendor/elephant-goldfish-model/agents/design_critic.md`, standard `resources/document_standards/feature-spec-standard.md`. Each round was a new subagent with no conversation history, given only the doc, the persona, the standard and the repository files the doc links to. The front matter records the final round (round 4), which read revision 4 of the doc (committed). Rounds 1 to 3 said NO-GO and are kept below; every Blocker they raised was fixed in code and tested before the next round.

Deviation from upstream: EGM allows one re-audit per stage. This design took three re-audits because each round found real, reproducible bugs in the gate itself, and the gate cannot merge without a GO. Round 4 was scoped as a final re-audit that verified each earlier fix against the code.

## Round 4: GO (0 Blockers, 3 Majors, 7 Nits) on doc_sha256 b17bb3cc…

The reviewer verified fixes 1 to 6 in the code (with file and line references) and found fix 7 only partial.

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Major | `scripts/pr-manager.js` (called by `agent-automerge.yml` and `merge-branch.yml`) judges only checks that already reported and can merge before `design-review` registers; the doc named only the ship gate. | Recorded in Accepted trade-offs as a race with a named follow-up (reuse `summarizeChecks` with `expectedChecks`); the push run on `main` still goes red and opens an issue. |
| 2 | Major | A vendored EGM update could never pass: CI compared the manifest with the base policy's pin. Moving `upstream.commit` also breaks `egm_commit` on older stamped docs. | `verifyVendor` accepts the head policy's pin when the policy file is in the same change (a `zeroThreshold` path, so it needs its own design). Test added. Update procedure, including re-stamping older docs, written in Policy. |
| 3 | Major | A check run with an empty workflow name (Checks API from any App) satisfied `expectedChecks`. | `summarizeChecks` now requires the exact workflow name; empty fails. Test added. |
| 4 | Nit | Workflow text said the fallback applies only when the base is `main`. | Matched to the code: any base without the gate. |
| 5 | Nit | Implementation step 5 described the old `summarizeChecks`. | Updated with the workflow-name, status and skipped rules. |
| 6 | Nit | Doc said icons were left out, but the SVG icon is vendored. | Corrected: only the PNG is left out. |
| 7 | Nit | `stamp` checks earlier revisions across all history, CI only `merge-base..head`. | Recorded in Accepted trade-offs; CI is the authority. |
| 8 | Nit | Report paths are not confined to `reviewRoot/<slug>/`. | Recorded in Accepted trade-offs as a follow-up. |
| 9 | Nit | Files added under `vendor/` but missing from the manifest are not flagged. | Accepted: `zeroThreshold` already demands a design for any vendored file. |
| 10 | Nit | Test hashes raw bytes, CI hashes `git show` text. | Accepted: the repository has no end-of-line rule for `vendor/`; both agree today. |

## Round 3: NO-GO (2 Blockers, 7 Majors) on doc_sha256 41f37c…

Fresh subagent of type `egm-design` (the project agent registered by then), same standard and context. This round went past upstream's one re-audit cap on purpose, because the gate needs a GO and round 2 found real bugs.

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Blocker | The 20-line threshold let a small edit to the gate, its policy, the ship gate or the EGM personas through with no design. | `zeroThreshold` in the policy: any change to those paths needs a design. Tested. |
| 2 | Blocker | Only readiness had to be in the change; old comprehension and adversarial reports of an old revision could be reused. | All three reports the stamp names must be added or edited in the change, and earlier `doc_sha256` values must be revisions committed in `merge-base..head`. Tested. |
| 3 | Major | Bootstrap: the merge push of this PR would run the base's (absent) gate and turn `main` red. | When the base has no gate, the change's copy runs with a notice. |
| 4 | Major | The manifest test ran only in the full suite, not before merge. | The gate verifies `MANIFEST.sha256` itself when vendored files change; `fastTests` gains the gate test. |
| 5 | Major | The skill said backticked globs count. | Skill text aligned: exact paths only. |
| 6 | Major | A same-named check run from another workflow, or a skipped run, could satisfy `expectedChecks`. | Must come from the "Design review" workflow and conclude `SUCCESS`. Tested. The status-forging denial of service is recorded. |
| 7 | Major | Other auto-merge workflows and npm publish scripts were unprotected. | Added to gate-logic and release areas. |
| 8 | Major | The standing approval that lets agents merge human-review paths had no source. | Cited (project settings, since 25 Nov 2026). |
| 9 | Major | Alternative C rested on an owner preference, not a technical reason. | Rewritten on technical grounds. |
| 10 | Nit | Base vs merge base for "doc text changed"; section check overstated; `pull_request_target` claim unsourced; fork PRs unmentioned; package-size incident not caught. | All stated in the doc. |

## Round 2: NO-GO (3 Blockers, 5 Majors, 4 Nits) on doc_sha256 8bc0961f…

Fresh subagent (a new run, not a resume), same persona, standard and context list, plus `config/ship-policy.json` and the design-review skill. It confirmed two findings by calling the gate's exported functions in memory. Upstream allows one re-audit per stage; this was it. Round 3 below goes past that cap on purpose, because the gate requires a GO and round 2 found real bugs; the deviation is recorded here.

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Blocker | The stamp regex matched the FIRST `<!-- design-review` line, so a doc that quotes the format (this one does) was hashed only up to the quote; everything after could change after GO. Reproduced: 248 lines hashed as 97. | `splitStamp` takes the last marker and requires only whitespace after `-->`. Test: a doc quoting the stamp in a fence is hashed in full. |
| 2 | Blocker | "Adds or edits" meant "path in the diff": re-running `stamp` (only `stamped_at` changes) or adding trailing whitespace re-bound an old GO doc; backticked globs made a broad doc a near-universal pass. | The doc's hashed text must differ from the base commit's; the readiness report must be in the range; glob coverage removed (exact paths only). Tests for re-stamp, whitespace, readiness-in-range and globs. |
| 3 | Blocker | CUJ 1 says agents merge human-review PRs, yet the YAML defence relied on a human reading them. | Doc states plainly: agents act with the owner's credentials; stopping a deliberately subversive agent is a Non-Goal; the YAML gap is an accepted trade-off; base-YAML check run via `pull_request_target`/`workflow_run` is the follow-up. |
| 4 | Major | A commit status named `design-review` could stand in for the check run. | `summarizeChecks` counts expected checks only from check runs; a status context with that name is failing. Tested. |
| 5 | Major | Most protected paths auto-merge with only the self-authored review. | Stated in CUJ 1 and Accepted trade-offs with the path list. |
| 6 | Major | `MANIFEST.sha256`, vendored skills and command files unprotected; manifest regenerable in the same PR. | `alwaysProtect` now covers all of `vendor/elephant-goldfish-model/**` and the command files; the manifest's hash is pinned in the policy and tested. |
| 7 | Major | Motivating incidents were conduct failures; metrics measure compliance only. | Incidents replaced with design-level ones in these areas (PR #5424 gate defaults, the unpublished release in CHANGELOG); outcome metric added (reverts and hotfixes within 7 days). |
| 8 | Major | `GITHUB_TOKEN` pushes start no run; dispatch checks only `HEAD~1`. | Stated under "Push signal only, with gaps"; scheduled sweep named as follow-up. |
| 9 | Nit | `blockers` optional; `egm_commit` unchecked. | `blockers` required; `egm_commit` must equal the pin. Tested. |
| 10 | Nit | Alternative B cites an unlinked owner rule. | Rests on technical reasons now. |
| 11 | Nit | `pull_request_target`/`workflow_run` can post a check run on the head SHA. | Added to Alternative F as the follow-up. |
| 12 | Nit | Push auto-linking plus finding 2. | Closed by the finding-2 fix. |

## Round 1: NO-GO (2 Blockers, 8 Majors, 4 Nits) on doc_sha256 58f23a7b…

Fresh subagent with persona `agents/design_critic.md` (Mode: REVIEW), standard `resources/document_standards/feature-spec-standard.md`, the target and the files it names. Findings copied from the reviewer, condensed; the Resolution column is the Elephant's.

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Blocker | An old GO doc can be reused by any later PR: coverage is a substring match and nothing ties the doc to the change, so this doc (which names many protected files) would become a permanent universal pass. | A linked doc only counts if the change adds or edits it (`base...head`); coverage now matches whole path tokens or backticked globs, not substrings. Design-then-build in two PRs means the build PR updates the doc and re-runs readiness. |
| 2 | Blocker | The `design-review-exempt` label is not authenticated: any token with triage access (including an agent running under the repository owner's identity) can add it, and the ship gate then merges. | Label removed from policy, gate and docs. No in-band bypass. Hotfixes go under the threshold or by direct push, which turns `main` red and opens an issue. |
| 3 | Major | On `pull_request` the workflow YAML comes from the PR, so "a PR cannot loosen the gate" is false; the bootstrap fallback runs the PR's copy for any base branch. | Goal reworded to what is true: the gate script and policy come from the base; the YAML's integrity rests on `.github/workflows/**` being a human-review path in `config/ship-policy.json` (never auto-merged). Bootstrap fallback limited to a PR into `main` when `main` lacks the gate. `pull_request_target` recorded as an alternative. |
| 4 | Major | The ship gate treats a missing `design-review` check as green. | `config/ship-policy.json` gains `expectedChecks: ["design-review"]`; `summarizeChecks` reports an absent expected check as pending, so the merge step waits and then hands off. Tested. |
| 5 | Major | Areas miss real gate, release and billing code (server.js billing routes, owner-admin, deploy-policy, package.json, publish scripts, adapter gates, the ship gate itself); logic can be relocated to an unprotected file. | Added `adapters/**/*-gate.js`, `scripts/deploy-policy.js`, `scripts/deploy-gcp.sh`, `deploy-verify.yml`, `npm-published-versions.yml`, `scripts/ship-policy.js`, `config/ship-policy.json`, `ship-gate.yml`. `src/api/server.js` and `package.json` stay out (they change in most PRs) and are listed in Accepted trade-offs with the relocation loophole. |
| 6 | Major | Reviewer personas, standards and adapters are unprotected Markdown; a routine PR could soften "GO". | `alwaysProtect` in the policy puts vendored `agents/**`, `resources/**`, `.claude/agents/egm-*.md`, `.cursor/agents/egm-*.md`, `.cursor/rules/egm.mdc` and the design-review skill in gate-logic despite the Markdown exclusion. `vendor/elephant-goldfish-model/MANIFEST.sha256` plus a test enforce "unmodified". |
| 7 | Major | Earlier-revision hashes for comprehension and adversarial are unchecked. | On a PR the gate requires each earlier `doc_sha256` to equal the hash of a committed revision of the doc; `stamp` checks the same locally. Readiness is given the adversarial report and must say each Blocker and Major is resolved. |
| 8 | Major | Alternative D overstates enforcement; `reviewer_run` reuse across docs unchecked; reports swappable after stamping. | Wording fixed (read-only comes from the adapters, checked by tests). The stamp records each report's sha256 and the gate compares. A test enforces `reviewer_run` unique across every stamped doc in the repo. |
| 9 | Major | Direct pushes: a red status nobody reads; a push runs the pushed gate. | Push runs extract gate and policy from `before`; a red push run opens or updates an issue labelled `design-review`. |
| 10 | Major | Rejections attributed to the owner without links. | Alternatives B and C cite their sources. |
| 11 | Nit | `PR_LABELS` may be `null` on push. | Labels are no longer read. |
| 12 | Nit | Problem count unsourced; metrics only in the implementation section. | Count sourced; success metrics added to Goals. |
| 13 | Nit | Risks: hotfix over 20 lines, cancelled runs. | Added to Accepted trade-offs. |
| 14 | Nit | Binary files count 0; relocation. | Recorded. |
