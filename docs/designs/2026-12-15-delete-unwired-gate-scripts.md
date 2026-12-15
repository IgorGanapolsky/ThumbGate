# Delete two unwired gate scripts

Date: 2026-12-15. Status: design for Elephant-Goldfish review (`.claude/skills/design-review/SKILL.md`).

## Problem

`scripts/gates/cloud-egress-confirm.js` (130 lines) and `scripts/post-action-verification-window.js` (362 lines) are complete features that nothing runs. A `git grep` for either name outside `docs/designs/` matches only the first file's own header comment; neither is in a hook config, workflow, `package.json` script or `package.json` `files`, and no test imports them. `docs/designs/tech-debt-audit-20261113.md` (lines 54 to 56) kept them on 2026-11-13 as "wire or delete is a product decision" and nobody wired them in the month since. The repository root cleanup the owner asked for this week treats dead code as clutter. Because `scripts/gates/**` is a gate-logic path under `config/design-review-policy.json`, deleting 20+ lines there needs a reviewed design.

What each does, in one line:
- `cloud-egress-confirm.js`: a PreToolUse hook that would block `WebFetch`, upload tools and `curl`/`wget` when the payload names a repo-local file, unless `THUMBGATE_CLOUD_EGRESS_OK=1`; it logs to `.thumbgate/cloud-egress.jsonl`.
- `post-action-verification-window.js`: a hook that re-reads a `gh issue edit` result two minutes later and reports if another actor reverted it.

## Plan

Delete both files in one small PR. Keep the idea: record the "wire it" option as a Linear issue (the repository's rule is zero GitHub issues for unstarted features) that quotes the two file headers and links the last commit that contains them, so reviving either is `git show <sha>:<path>`.

Not changed: `config/gates/**`, `scripts/gates-engine.js`, any hook configuration, `tests/capability-wiring-ratchet.test.js` (the orphan ratchet allows up to 7 orphan scripts; removing two lowers the count but the constant is left alone so another PR is not forced to rebase on it).

## Alternatives

1. Wire both into `.claude/settings.json`. Rejected for this change: wiring is a behaviour change with false-positive risk (a `curl` gate that blocks local file uploads would trip normal work), needs its own design and tests, and has had no owner for a month. The Linear issue keeps it available.
2. Leave them and document them as "unwired". Rejected: they stay counted as orphan scripts against a ratchet and stay as dead code in a gate directory, which is the clutter the cleanup targets.
3. Move them to `docs/` as reference snippets. Rejected: it keeps 490 lines of untested code in the tree with no reader; git history is the archive.

## Files

Deleted: `scripts/gates/cloud-egress-confirm.js`, `scripts/post-action-verification-window.js`.

Edited: `docs/designs/tech-debt-audit-20261113.md` (one sentence under the "Kept, on purpose" paragraph noting the deletion and the Linear issue).

## Detailed Implementation Plan

1. Branch from `origin/main`. Record the last SHA that contains the files: `git log -1 --format=%H -- scripts/gates/cloud-egress-confirm.js scripts/post-action-verification-window.js`.
2. `git rm` both files. Add the one sentence to the audit doc with that SHA and the Linear issue id.
3. Re-run `git grep -nE "cloud-egress-confirm|post-action-verification-window" -- . ':!docs/designs'`; expect no hits.
4. Run and show: `node --test tests/capability-wiring-ratchet.test.js tests/test-suite-parity.test.js tests/public-package-parity.test.js tests/design-review-gate.test.js tests/docs-drift-check.test.js`, `node scripts/docs-drift-check.js`, and an `npm pack --dry-run --json` file list diff against `origin/main` (expect no change; neither file is shipped).
5. PR body carries `Design-Doc: docs/designs/2026-12-15-delete-unwired-gate-scripts.md` and the SHA. PR size is about 500 lines plus this doc and three reports, under the 1,000-line limit.
6. Rollback: `git revert` the merge commit, or `git show <sha>:<path> > <path>`.

## Risks and limits

- A user or private branch may rely on the scripts by path. Nothing in this repository does, and neither ships in the npm package, so no installed copy contains them.
- The deletion removes two security-looking features. They were never active, so no protection is lost; the Linear issue keeps the wire option visible.
- This design was requested by the coordinator session and rests on the owner's standing rule to decide rather than ask; the owner can revert it with one command.
