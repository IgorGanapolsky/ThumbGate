---
name: repo-zero-backlog
description: >
  Keep IgorGanapolsky/ThumbGate at zero backlog: every open PR merged or closed,
  every non-contributor issue resolved, and zero open Dependabot and
  code-scanning alerts. Use on the hourly schedule, at session start, or when
  Igor says "handle the repo", "clean up", or sends a screenshot of open PRs,
  issues, security alerts or the repository root. Never waits on Igor.
---

# Repo Zero Backlog

Igor (2026-12-01, "EMERGENCY ... i am sick and tired of telling you to handle
our repo"): the agent owns this repository end to end. Nobody waits on Igor.
CLAUDE.md "Own the Repo" is the rule; this skill is the runbook.

When GraphQL is unavailable, use paginated REST for the inventory. Obtain complete thread status through an available review integration. Treat incomplete results as unknown.

## 0. Count before

Follow the [mandatory repository checks](../../../docs/agents/session-protocol.md#mandatory-repository-checks) and [ownership inventory](../../../.agents/skills/thumbgate-work-ownership/SKILL.md) even at zero open PRs. Include every page, current CI, branches, worktrees, root paths, and open Dependabot and code scanning alerts. Record unavailable counts as unknown.

If code scanning returns HTTP 403, check for a recent authorized report before dispatching the
`security-alerts-report.yml` workflow (`gh api -X POST
repos/IgorGanapolsky/ThumbGate/actions/workflows/security-alerts-report.yml/dispatches -f ref=main`),
then read the `code-scanning-alerts` artifact (`alerts.jsonl`: number, rule,
severity, path, line, message) from that run.

## 1. Pull requests

Follow [PR sweeper](../pr-sweeper/SKILL.md). Keep one owner and one canonical PR. Coordinate with the active writer on the precise failure. Take over only after verifying ownership and lease state. Preserve unique work when resolving duplicates.
- `design-review` red: write the doc with `.claude/skills/design-review/SKILL.md`
  and add the `Design-Doc:` line. Never fake a review.
- Contributor fork PRs you can't push to: recreate the change on your own
  branch with `Co-authored-by: <login> <id+login@users.noreply.github.com>`,
  merge it, then close the fork PR with a thank-you comment naming the merge.
- Duplicates and superseded PRs: close with a comment naming the replacement.

## 2. Issues

- `good first issue` / `help wanted`: leave open for contributors.
- `design-review` ("Design review missing on main"): write the design doc for
  that commit in a follow-up PR, then verify the merged fix and passing check before closing.
- `[Agent]` Mac tasks: do them through the Mac route (`mac-dispatch` skill) or
  close them once verified done. Never touch `~/workspace/projects`.
- Anything else: fix it, or close it with the reason and evidence.

## 2b. Repository root

- `node --test tests/root-entries.test.js` must pass. It lists every allowed
  root entry with the reason it must sit there, and it runs in `npm test`.
- A new root file or folder: move it under `docs/`, `marketing/`, `adapters/`,
  `scripts/` or `tests/` in a PR the same hour, updating every reference.
  Add it to `ALLOWED` only when a tool, host or registry reads it at the root.
- Igor, 2026-12-16: "repo is in complete disarray, disorganized stray files".

## 3. Security alerts

- Dependabot: bump the package or add an `overrides` entry pinned to the
  first patched version, regenerate `package-lock.json`, and check the new
  version still loads on Node 20 and 22. One PR for the batch.
- Code scanning: fix in batches of one rule at a time (one PR per rule).
  Dismiss only a proven false positive, through `security-alerts-report.yml`
  with `dismiss`, `reason` and a `comment` that says why. Never dismiss to make
  a number go down.

## 4. Report

Count after, with PR links. If something truly needs Igor's words (it almost
never does), collect every item into ONE message with exact PR or alert
numbers. Never send him a to-do list.
