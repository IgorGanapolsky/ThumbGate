---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-10-github-tarball-channel.md
doc_sha256: 10a40e997b57e6bd0428dd16d9256a694f267a2899fce6598fa468155cd5b378
reviewer_run: aab7bf9e9d85ef626
verdict: GO
blockers: 0
---

# Adversarial design review (fresh Goldfish, doc plus code), round 5

Earlier rounds, each a new subagent, found Blockers that were fixed before this round:
- Round 1: write token visible to dependency code during the smoke install; `workflow_dispatch` could publish from any branch; versions mutable. Fixed: four jobs with the write token only in `publish`, artifact uploaded before dependency code, main-only guard, immutable versions.
- Round 2: the artifact could be rewritten by install code before upload. Fixed: SHA-256 fixed as a job output by `pack`.
- Round 3: rollback could be undone by a workflow run. Fixed: `config/channel-withdrawn.txt`, a rollback order, and a re-check at publish time.
- Round 4: the withdrawal check failed open when the API call failed. Fixed: fail-closed read into a variable, whitespace-tolerant compare.

## Round 5 result: no Blocker. Verified correct
Job gating through `needs` and `needed`; token placement and `persist-credentials: false`; injection safety (values enter through `env:` and the version is regex-validated twice); `main()` wrapper against truncated downloads; fail-closed pointer disagreement; the server route.

## Major (resolved in code and doc after this round, or accepted)
1. The heal path could bless a truncated tarball by writing a checksum from published bytes. Fixed: with a checksum present the tarball must match it or the run fails red; without a checksum the tarball is deleted and the tested one uploaded.
2. A rollback could race an in-flight publish. Fixed: `check_withdrawn` also runs just before the pointer moves, and rollback step 0 cancels in-flight runs.
3. `grep -q` on a pipe from `gh` could fail with SIGPIPE under `pipefail`. Fixed: output captured to a variable first.
4. The npm 12 retry pattern is unverified and CI may never hit the branch. Accepted and documented; a stand-in `npm` test covers the retry logic.

## Nit
Pointer can stay on a withdrawn version if rollback step 2 is skipped (documented); empty-list check weakness (comment header keeps the file non-empty, documented); branch-dispatched runs can displace a pending main run (the daily schedule recovers); `live` cannot detect a stale-but-consistent pointer (documented as detect-only); tracking link for the 2026-12-17 follow-up (owner and date recorded).

Verdict: GO
