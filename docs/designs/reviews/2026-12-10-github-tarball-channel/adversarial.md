---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-10-github-tarball-channel.md
doc_sha256: d8d5b463a0fd94ed1d58e37ba0cd947c0eb1033dee4914a080dbcca87b55281e
reviewer_run: a96d0cae6b3813ef8
verdict: GO
blockers: 0
---

# Design critic review (fresh Goldfish, feature-spec standard)

The reviewer read the doc, public/install.sh, the workflow, config/channel-withdrawn.txt, the /install.sh route and the tests. Workflow, route and installer matched the doc (four jobs, fail-closed withdrawal check run twice, immutable versions, forward-only pointer, HTTPS-only curl).

## Blocker
None.

## Major (carried, not addressed in this wording-only revision)
1. The real npm 12 path is: native check fails, then prebuild-install from inside node_modules/better-sqlite3, then npm rebuild. prebuild-install downloads a native binary from better-sqlite3's GitHub releases, outside the SHA-256 check and not listed as a trust root.
2. Two rejection rationales are unlinked (discussion 213536 "8+ days"; "1.92.1 diff held no malicious code").
3. The publish path has no human gate; environment gate and attestation are deferred to 2026-12-17.
4. Open question whether a parallel channel conflicts with npm's pending decision; terms of service not checked.

## Nit
Goals line should say "ThumbGate's own tarball" (dependencies still come from npm); release asset cap of 1,000; scheduled workflows disable after 60 days idle; rollback relies on the owner's gh credentials; small cut/field mismatch in the rollback pointer line; mirror override trusts the mirror's SHA.

## Resolution
No design change in this revision. Items 1 and 3 are real and are tracked as follow-ups (attestation and environment gate by 2026-12-17; document the prebuild-install trust root). Items 2 and 4 are documentation and policy notes.

verdict: GO
