---
name: thumbgate-repo-hygiene
description: Use in IgorGanapolsky/ThumbGate at session start, before adding or moving files, before a commit, and when a screenshot or audit shows repository clutter. Check the Git index, preserve working changes and verify runtime paths.
---

# Keep the ThumbGate tree clean

Read the checkout's `docs/agents/session-protocol.md`. Work only in a checkout you own. Treat screenshots as leads and verify the live branch.

## Establish the baseline

Run from the repository root.

```sh
git remote
git worktree list
node scripts/session-lease.js check
git status --short --branch --untracked-files=all
git ls-tree --name-only HEAD
git ls-files --others --exclude-standard
```

Check the default branch, current SHA, active work and existing cleanup PRs. If the checkout is empty, stale, dirty or leased by someone else, preserve it and use an isolated checkout of the verified repository. Never use a blanket clean, reset, prune or stage-all operation.

## Decide where each file belongs

- Keep host, installer and registry entry points at the paths their consumers require. A dot directory alone is no evidence of clutter.
- Put durable guides in `docs/`, specifications in `docs/specs/`, the session-start `gate-program.md` at the project root, scenario guides in `evals/harnesses/`, host files in `adapters/`, tests in `tests/` and reviewed campaign material in `marketing/distribution/`.
- Write previews, screenshots, generated drafts and logs to ignored `reports/` or a temporary directory. Keep private state outside the public tree. Verify the ignore rule with `git check-ignore -v`. Fix the writer if an artifact returns.
- For each move, search literal and constructed paths, packaging, links and downstream jobs. Update consumers and add a regression test. Preserve local overrides. Require a concrete consumer and a test for a new root entry.
- If ownership or external use is unclear, retain the file and record exactly what needs checking.

## Prove the result

Stage only named paths. Run these checks on the trusted tree and report any missing test.

```sh
git diff --cached --name-status
git diff --cached --check
node --test tests/public-repo-hygiene.test.js
node --test tests/root-entries.test.js
node scripts/docs-reference-check.js
npm pack --dry-run --ignore-scripts --json
```

Test the consumers of every moved file. Compare the pack manifest paths and byte counts with the baseline. Keep the existing package limits.

Recheck untracked files after running the generators. Report tracked files, root entries, moved and deleted paths with reasons, tests, coverage scope and any remaining exceptions. Use `thumbgate-work-ownership` for the PR and follow-up.
