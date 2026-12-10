---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-10-github-tarball-channel.md
doc_sha256: 3f6a7e0c620d0f62c58b07b13725f2a8d179277b1e1beef82d307ebee2701f2d
reviewer_run: a637f67854a01121a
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
