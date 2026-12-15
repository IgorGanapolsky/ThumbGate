# Delete two unwired gate scripts

Date: 2026-12-15. Status: design for Elephant-Goldfish review (`.claude/skills/design-review/SKILL.md`).

## Problem

`scripts/gates/cloud-egress-confirm.js` (130 lines) and `scripts/post-action-verification-window.js` (362 lines, 492 together) are complete features that nothing runs. A `git grep` for either name outside `docs/designs/` matches only the first file's own header comment; neither is in a hook config, workflow, `package.json` script or `package.json` `files`, and no test imports them. `docs/designs/tech-debt-audit-20261113.md` (lines 54 to 56) kept them on 2026-11-13 as "wire or delete is a product decision" and nobody wired them in the month since. The owner asked on 2026-12-15 for the repository to be cleaned of "garbage disorganized files", and the project coordinator, applying the owner's standing rule to decide rather than ask, directed that these two be deleted and the wire option recorded elsewhere. Basis for "dead": no caller, no config entry, no test and no owner in a month; the audit's own gate was that someone decide, and the decision is now made, reversibly. Because `scripts/gates/**` is a gate-logic path under `config/design-review-policy.json`, deleting 20+ lines there needs a reviewed design.

What each does, in one line:
- `cloud-egress-confirm.js`: a PreToolUse hook that would block `WebFetch`, upload tools and `curl`/`wget` when the payload names a repo-local file, unless `THUMBGATE_CLOUD_EGRESS_OK=1`; it logs to `.thumbgate/cloud-egress.jsonl`.
- `post-action-verification-window.js`: a hook that re-reads a `gh issue edit` result two minutes later and reports if another actor reverted it.

## Plan

Delete both files in one small PR. Keep the idea: the "wire it" option is already recorded as Linear issue AGENT-3890 (team Agent Operations, backlog; the repository's rule is zero GitHub issues for unstarted features). It quotes what each file does and names `beb9dd3faea5c4e05c98456688bf150c6c071bf8`, the last commit on `main` that contains them, so reviving either is `git show beb9dd3faea5c4e05c98456688bf150c6c071bf8:<path>`.

Not changed: `config/gates/**`, `scripts/gates-engine.js`, any hook configuration, and `tests/capability-wiring-ratchet.test.js`. That test counts a script as wired when its name appears in any tracked non-test file, and `docs/designs/*.md` mention both names, so neither is a current orphan and deleting them does not change the count or the cap of 7; if the names stop appearing in docs later, nothing is affected either. This departs on purpose from the audit's line to lower `MAX_ORPHANS` per removal, because there is nothing to lower.

Overlap with shipped protection: `config/risk-taxonomy.json` lists the `secret-egress` and `deny-network-egress` gates, which already cover part of what the egress script was meant to do (secrets leaving, network deny). What the deleted script added (a confirm prompt for repo files sent to a cloud tool) is recorded in AGENT-3890 as the uncovered part.

## Alternatives

1. Wire both into `.claude/settings.json`. Rejected for this change: wiring is a behaviour change with false-positive risk (a `curl` gate that blocks local file uploads would trip normal work), needs its own design and tests, and has had no owner for a month. The Linear issue keeps it available.
2. Leave them and document them as "unwired". Rejected: they stay counted as orphan scripts against a ratchet and stay as dead code in a gate directory, which is the clutter the cleanup targets.
3. Move them to `docs/` as reference snippets. Rejected: it keeps 490 lines of untested code in the tree with no reader; git history is the archive.

## Files

Deleted: `scripts/gates/cloud-egress-confirm.js`, `scripts/post-action-verification-window.js`.

Edited: `docs/designs/tech-debt-audit-20261113.md` (one sentence under the "Kept, on purpose" paragraph noting the deletion and the Linear issue).

## Detailed Implementation Plan

1. Branch from `origin/main`. The last SHA that contains the files is `beb9dd3faea5c4e05c98456688bf150c6c071bf8` (`git log -1 --format=%H origin/main -- scripts/gates/cloud-egress-confirm.js scripts/post-action-verification-window.js`); AGENT-3890 already exists.
2. `git rm` both files. Add one sentence under the "Kept, on purpose" paragraph (lines 54 to 56 of `docs/designs/tech-debt-audit-20261113.md`, the same place cited above) saying they were deleted on 2026-12-15, with that SHA and AGENT-3890.
3. Re-run `git grep -nE "cloud-egress-confirm|post-action-verification-window" -- . ':!docs/designs'`; expect no hits.
4. Run and show; each must pass: `node --test tests/capability-wiring-ratchet.test.js` (orphan count stays at or under 7), `tests/test-suite-parity.test.js` and `tests/public-package-parity.test.js` (test and package lists still agree), `tests/design-review-gate.test.js` (gate script unchanged), `tests/docs-drift-check.test.js`; then `node scripts/docs-drift-check.js` (no drift), and a diff of the sorted `npm pack --dry-run --json` file lists of `origin/main` and the branch (expect identical; neither file is shipped).
5. PR body carries `Design-Doc: docs/designs/2026-12-15-delete-unwired-gate-scripts.md` and the SHA. PR size is about 500 lines plus this doc and three reports, under the 1,000-line limit of `scripts/pr-size-check.js`, with the three review reports counted.
6. Rollback: `git revert` the merge commit, or `git show <sha>:<path> > <path>`.

## Risks and limits

- A user or private branch may rely on the scripts by path. Nothing in this repository does, and neither ships in the npm package, so no installed copy contains them.
- The deletion removes two security-looking features. They were never active, so no protection is lost; the Linear issue keeps the wire option visible.
- The audit left this as an owner decision. It is made here on the owner's standing rule to decide rather than ask, is reversible (see rollback), and the owner is told in the report that sends this change.

<!-- design-review
verdict: GO
doc_sha256: 75060265f500259cf0ca62f0d801c0c39f8775cc190d62bb5040e16346f85fef
author_run: session_01XTbxEWGFpumcy22nUbPD6F
stamped_at: 2026-12-15T21:55:17Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-15-delete-unwired-gate-scripts/comprehension.md
report_sha256 comprehension: b0fe2cca1831d90b65d023f75dea1b38ade6258b65f10c193c239004a9beea4c
review adversarial: docs/designs/reviews/2026-12-15-delete-unwired-gate-scripts/adversarial.md
report_sha256 adversarial: 87380cb87cef1c62b6e265e3e3aae62c36cb72dd0348e5e3e295da93919af18c
review readiness: docs/designs/reviews/2026-12-15-delete-unwired-gate-scripts/readiness.md
report_sha256 readiness: efba20ba5afa141c10b5b770dce99aae1843f0c568c59b0674aa1e9c9c6e11e7
-->
