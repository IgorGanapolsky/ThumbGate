---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-16-root-cleanup-round-5.md
doc_sha256: 6213f32d67c4cbddb9049650f133dfec257434a60d9f1aff1721cf142098fb74
reviewer_run: afe30fece8d3bc688
verdict: GO
blockers: 0
---

## Initial review

Reviewer ae33cd61bae5a1e92 read revision 93b43f49 (commit 82f2290b3) and returned GO with 0 Blockers. Majors: the docs/npm contradiction about the README negation, a wrong "same Docker image contents" claim, Files entries without per-file explanations, and no explanation of contractPaths and observe mode. Nits covered jargon, the layout-table format, the README trim, deploy-scope.sh, the daily deploy and the unnamed tests. The revision answers each one.

## Re-review (revision 6213f32d, commit e04f313db)

Fresh reviewer afe30fece8d3bc688: GO, 0 Blockers. It paraphrased the change, the current system and the verification without gaps.

Majors and how the final text answers them:

1. Other policy keys that match the new paths. The Risks section now notes the `codePaths` `src/**` warning for leash-page edits; `config/openapi/**` sits under `config/`, whose keys already cover the folder.
2. Outbound scan test unnamed. Files now names `tests/no-*-outbound.test.js` and says `src` stays in its scan list.
3. Which `files` entry ships the spec. Step 5 quotes the single-file entry and says why the numbered folders stay out.
4. Post-deploy curls had no expected output. Step 5 of the implementation plan now gives both and says the deployment test, not the curl, proves the moved file.

Minors fixed: future-tense route change, "two globs become three", "same set of 853 files" with the one path change, the layout table that holds `conformance` and `marketing`. Nits fixed: "floor" reworded.
