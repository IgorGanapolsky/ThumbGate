---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-15-root-cleanup-round-2.md
doc_sha256: 55230fdcfc3de213fb23c047badb6f7d86a8a9ca40859c5ea79df39c62647efc
reviewer_run: af62356a076f16484
verdict: GO
blockers: 0
---

# Comprehension review (first draft, before scope was reduced)

The reviewer read only the first draft (seven moves and two gate-script deletions) and could paraphrase every section: no Blocker.

## Majors and how they were resolved in the final text

1. "Protected path", "release area", "gate-area work (20+ lines)" were undefined. Resolution: the Plan now names `config/design-review-policy.json` and says `scripts/sync-version.js` is a release-area file.
2. "Ship gate" and "package-boundary ceiling" were undefined and the file counts were missing. Resolution: Risks gives 844 files against a 843 ceiling, and the plan says the ship gate squash-merges when checks are green with zero open threads.
3. Round 1 PR numbers had no summary. Resolution: the Problem section now lists the five PRs and what each did.
4. "Nothing calls the two gate scripts" was thinly evidenced. Resolution: moot; the deletion was dropped from scope after the adversarial review.
5. The 86 to 79 count did not reconcile and it was unclear whether `marketing/` is new. Resolution: the count is now 86 to 82 (four entries) and the doc states `marketing/` already exists.
6. `rule-packs.test.js` was tied to the wrong folder in the table. Resolution: the table now ties it to `distribution/` and `packs/` has only the prose reference.

## Nits

Undefined terms "agensi" and "PAX" (PAX no longer appears), the unnamed owner, who merges, why those eight tests are run, and the long stay-list. Resolution: the stay-list is now a table with the pin and the change that would unlock each entry.
