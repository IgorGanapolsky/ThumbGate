---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-10-github-tarball-channel.md
doc_sha256: 608049f9e77595e851a97a2f1f8c65a404664b20f6623e90ffac46436538f562
reviewer_run: aa034027250e8fde0
verdict: GO
blockers: 0
---

# Implementation readiness review (fresh Goldfish, final text)

An earlier pass of this review on the same text found a Blocker: the workflow file on disk had lost its `test` and `publish` jobs through a bad scripted edit and was invalid. It was restored and this pass traced it again.

## Result
The restored workflow defines exactly `pack`, `test`, `publish` and `live`, with the `needs` chain pack, test, publish, live. Triggers, permissions (`contents: write` only on `publish`), the SHA-256 hand-off, `check_withdrawn` (fail closed, run twice), immutable-version and heal rules, forward-only pointer, installer inputs, server route, tests and page copy all match the doc.

## Blocker
None.

## Major
1. No structural guard against a corrupted or incomplete workflow. Resolved after this review by a test in `tests/install-sh.test.js` asserting the four jobs, `needs`, and that `contents: write` appears only on `publish`.

## Nit
Undocumented `sync-version.js --check` step in `pack` (deliberate gate); stale "proposed" status line; the main-only guard sits on `pack` and the other jobs inherit it through `needs`; negligible SIGPIPE risk in the `pack` asset check; single-PR phasing is justified in the doc; the `EALLOWSCRIPTS` pattern and npm 12 behaviour are disclosed as unverified.

Verdict: GO

## Re-run on the final text (after one wording edit on line 7)
Fresh readiness pass, run aa034027250e8fde0: no Blocker, no Major. Nits: `pack` also runs `sync-version.js --check` (a deliberate gate), the workflow-structure test is not listed in the Test plan, uppercase hex digests are accepted but untested, skip propagation through `needs` is implicit, and two precedent citations are flagged unverified. The workflow, installer, route, tests, withdrawn list and page copy were traced and match the doc.

Verdict: GO
