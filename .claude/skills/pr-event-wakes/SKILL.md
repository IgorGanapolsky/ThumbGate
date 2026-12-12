---
name: pr-event-wakes
description: >
  How to handle GitHub activity wakes (CI results, bot comments, deploy
  previews, merges from main) on a PR this session opened, without filling
  the operator's chat. Use whenever a subscribed-PR notification arrives.
  Pairs with cloud-pr-landing, which covers opening, fixing and merging.
---

# PR Event Wakes

The operator follows the session on his phone. A status line for every bot
comment buries the one message that matters. Handle wakes quietly and speak
only when something changed that he needs.

## 1. On every wake

1. Read the current head: `gh api repos/<o>/<r>/pulls/<n> --jq '{head:.head.sha,draft,mergeable_state}'`.
2. If the event names a different sha than the head, it is stale. Check CI on
   the current head instead (`cloud-pr-landing` step 3).
3. Treat these as routine, needing no action and no message:
   - Netlify "processing" or "ready" comments.
   - Trunk's merge-queue instructions and CodeRabbit's "draft not reviewed"
     or summary-only comments.
   - A "Merge branch 'main' into …" commit by the operator or a workflow.
     It is a normal branch update, not a conflict.
   - `mergeable_state: unstable` while checks are still running.
   - A `check_suite.completed` event for an older head.
4. Act without asking when:
   - A required check is red. Read the failure body (`ci-failure-triage`),
     fix the root cause, push once.
   - A review thread is open. Verify the finding, fix or answer it, resolve it.
   - The PR is still a draft and its tests pass locally. Mark it ready
     (`cloud-pr-landing`). Drafts never get the ship gate's review.
     Exception: a PR that weakens a safety gate stays a draft until the
     operator's own message names it (`safety-boundaries`).
   - A merge conflict exists. Merge the base into the head. Never rebase or
     force-push a shared branch.

## 2. When to write to the operator

Write one message only when:

- the PR merged (with the evidence `verify` asks for);
- something is blocked on him, said once, naming exactly what and why; or
- a fix you pushed changed what the PR does.

Don't restate decisions you already asked him about. If one is still open,
he knows. Don't send "nothing to act on" messages.

## 3. Stop hooks that say a pushed branch has no remote branch

In a shallow clone the remote-tracking ref may be missing. Fetch it
(`git fetch --depth=1 origin <branch>:refs/remotes/origin/<branch>`), confirm
`git rev-list --count origin/<branch>..HEAD` is 0, and move on.
