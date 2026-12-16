---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-16-root-cleanup-round-5.md
doc_sha256: 6213f32d67c4cbddb9049650f133dfec257434a60d9f1aff1721cf142098fb74
reviewer_run: a03eaef98af2e93dc
verdict: GO
blockers: 0
---

## Initial review

Reviewer a9e50e38535a15e96 read revision 93b43f49 (commit 82f2290b3) and returned NO-GO.

**Blocker.** Moving `conformance/` breaks the raw GitHub URL that `docs/specs/provider-execution-attestation-v1.md` lists under "Permanent public links". Resolved: `conformance/` stays at the root, and the layout page and `ALLOWED` say why.

**Majors.** The npm deep path of the OpenAPI file changes (now a named risk and in the changeset); the leash page under `src/api/**` became a contract path (moved to `src/static/`, outside the glob, and `docs/specs/**` narrowed to the five moved files); the OpenAPI-dedupe alternative was missing (added with a technical reason).

**Nits.** MCPB bundle and Docker image contents, the negation rationale, the fallback masking a missing file, stale link text, rrsi-doctor output, mixed spec standards, no rollback note. All addressed in revision 6213f32d.

## Re-review (revision 6213f32d, commit e04f313db)

Fresh reviewer a03eaef98af2e93dc checked the doc against the code on disk: GO, 0 Blockers. It confirmed every earlier finding is handled, that no route, Docker copy, deploy trigger or stale reader breaks, that the glob `docs/specs/0*/**` matches only the four numbered folders, and that `ALLOWED` and the layout page list the same 69 entries.

Minors and how the final text answers them:

1. Rollback is gated, because a revert touches protected paths. The doc now names the forward fix in unprotected readers and says a full revert goes through `/design-review`.
2. Negation rationale had a false example and no test locked the exclusions. The example is gone, and a new `tests/package-boundary.test.js` test asserts the packed paths.
3. "Same contents" was false. The doc now says "same set of 853 files", one path change and the listed edits.

Nits fixed: the route tests pass through the fallback (noted), the review zip also gains the leash page (noted), the `codePaths` warning (noted), the layout page intro no longer overclaims, and the conformance alternative links this report. The `patch` changeset level is kept: no code path a consumer imports changes.
