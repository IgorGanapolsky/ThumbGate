---
name: cloud-pr-landing
description: >
  Land a ThumbGate PR from a Claude Code cloud session, where `gh` GraphQL,
  `gh pr view/checks`, the GitHub MCP server and Actions variables are
  blocked. Use when opening, watching, fixing, resolving threads on, or
  merging a PR from a cloud session, or when a stop hook says a pushed branch
  "has no remote branch".
---

# Landing a PR from a cloud session

Everything here was hit on 2026-12-11 (PR 6146). `steward` still sets the house
rules; this is only the cloud mechanics.

## 1. Clone and branch

- The session clone is shallow and tracks `main` only. After the first push,
  add the branch to the fetch refspec, or the stop hook reports
  "no remote branch" even though the push worked:

  ```bash
  git config --add remote.origin.fetch "+refs/heads/$B:refs/remotes/origin/$B"
  git config branch.$B.remote origin && git config branch.$B.merge refs/heads/$B
  git status -sb | head -1   # must show ...origin/$B
  ```

- `git config credential.username IgorGanapolsky` before the first push.

## 2. Open the PR (REST only)

```bash
gh api repos/IgorGanapolsky/ThumbGate/pulls -f title="..." -f head=$B -f base=main \
  -F body=@pr.md --jq '.html_url'
```

Ready, not draft: the ship gate and Codex review only start on ready PRs.
Then `subscribe_pr_activity` so CI and review events wake the session, and
`send_later` a safety-net check-in about 50 minutes out.

## 3. Read state without GraphQL

```bash
gh api repos/IgorGanapolsky/ThumbGate/commits/<sha>/check-runs \
  --jq '.check_runs[] | "\(.name)\t\(.status)\t\(.conclusion)"' | sort -u
gh api repos/IgorGanapolsky/ThumbGate/pulls/<n> --jq '{mergeable,mergeable_state,labels:[.labels[].name]}'
gh api repos/IgorGanapolsky/ThumbGate/pulls/<n>/ccr/review_threads \
  --jq '[.[] | select(.isResolved==false or .is_resolved==false)] | length'
```

A `check_suite.completed` event names a head sha: compare it to the current
head before treating CI as finished. `Entire Gates` and `CodeRabbit` often
finish last; `Entire Gates` red on "commits behind" is not a failure (`steward`).

## 4. Review findings

1. Verify each bot finding against the code (read the cited file, run the
   query) before changing anything.
2. Fix, commit, push once for the whole batch.
3. Reply on each thread: `gh api repos/.../pulls/<n>/comments/<id>/replies -f body="..."`.
4. Resolve: `gh api -X POST repos/.../pulls/<n>/ccr/comments/<id>/resolve`.
5. Re-count open threads (step 3). The rule in `.claude/rules/pr-thread-policy.md`
   asks for `gh pr view`; in a cloud session show the CCR count instead.

## 5. Merge

The ship gate labels skill, billing and release paths `needs-igor`. Per
CLAUDE.md ("Own the Repo") the agent merges those itself once every required
check is green and open threads are 0; `do-not-merge` and `igor-review` hold
it. Never approve, never touch labels, never `--admin`. Turn on auto-merge so
it lands when the last required check passes:

```bash
gh api -X PUT repos/IgorGanapolsky/ThumbGate/pulls/<n>/ccr/auto_merge -f merge_method=squash
```

If the repo routes merges through Trunk instead, comment `/trunk merge`.
After the merge, docs/skills-only PRs need no deploy check; anything under
`src/` or `public/` needs the Deployment Verification Gate in CLAUDE.md.
