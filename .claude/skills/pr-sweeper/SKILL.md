---
name: pr-sweeper
description: >
  Sweep every open PR in the repo (and any repo the session owns PRs in): fix
  red CI, resolve review threads, and verify readiness and delivery through
  the current ship policy. Use at session start, on a
  schedule, or whenever asked to "clean up PRs", "merge what's green", or
  "babysit PRs". Never approves and never bypasses protection.
---

# PR Sweeper — Drive Every Open PR To A Terminal State

CLAUDE.md "PR and CI Protocol" and "Session Hygiene Protocol" are the
contract; this skill is the runbook. Read them first if not already loaded.

## 1. Inventory

Follow the [mandatory checks](../../../docs/agents/session-protocol.md#mandatory-repository-checks) and [ownership skill](../../../.agents/skills/thumbgate-work-ownership/SKILL.md) for all pages, including drafts. Check ownership and holds before acting. Record every blocker even when several apply to one PR. Respect protected files, active leases, human work, unresolved review and the safety rules in `safety-boundaries`. Neither age nor a clean merge preview authorizes closing or deleting a branch.

## 2. Fix RED

Follow `ci-failure-triage`: read the failure body before forming a hypothesis,
reproduce locally, push ONE fix with a test. Never skip, disable or quarantine
a test. If `Verify changeset` fails, add a `.changeset/*.md` entry
(`"thumbgate": patch` + ≥20-char summary) only when release-relevant files
changed.

## 3. Undraft

Keep new work in draft. Require the completed change, its owner's intent, and a passing local `npm test` on the current head before marking it ready. Scoped tests help diagnose a failure but cannot satisfy this requirement.

## 4. Verify the ship gate

Follow the [ship pipeline](../../../docs/ops/ship-pipeline.md). Check the live SHA, required reviews, unresolved threads, Entire findings, CI, protected paths and holds as defined in the shared protocol. Use the existing PR. Check `gh workflow view ship-gate.yml --ref main --yaml` against the trusted policy. The `merge` job targets the tested SHA with `--match-head-commit`. Check for automatic branch deletion and require explicit approval and recovery evidence before allowing it. If the route cannot meet these requirements, record the blocker. Keep `agent-automerge.yml`, `npm run pr:manage` and `/trunk merge` inactive unless the trusted policy restores Trunk. Never run a publish command as a diagnostic.

If the session's permission layer refuses a merge-type action, that is a
REFUSED block (see `blocked-action-fallback`): don't retry it another way.
Record it once on the checklist/report and move on to the next PR.

Never: `gh pr merge --auto`, `--admin`, approving reviews, editing rulesets.
Don't ask the operator to click Ready or merge; when the safety layer reserves
the final merge for him, say so once in the report (`check-before-asking`).

## 5. Verify and close out

- Merged? `gh pr view <N> --json state,mergedAt,mergeCommit` must show MERGED.
- Confirm the merge is on the target and inspect jobs for that exact SHA. Check delivery independently for deployment changes.
- Apply the shared branch deletion rule. Remote deletion always requires explicit approval and recovery evidence.

## Report format

```
PR sweep <date>: <n> open → merged <a>, queued <b>, fixed <c>, blocked <d>
#<N> <title> — <state> — <evidence: check run URL / merge SHA / blocker quote>
```

States are separate and must not be merged into one word: code written · tests
passed · PR opened · queued · merged · deployed · outcome verified.
