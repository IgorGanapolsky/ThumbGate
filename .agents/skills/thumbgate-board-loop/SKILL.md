---
name: thumbgate-board-loop
description: Inspect a ThumbGate PR or issue backlog, including stale branches, blocked checks, screenshots and handoffs. Use the current repository policy before taking action.
---

# ThumbGate board review

From a trusted ThumbGate source checkout, run `node scripts/thumbgate-board-loop.js --json` for a preliminary read-only inventory. The older classifier includes historical queue assumptions. Do not apply its plan automatically or treat a check count as proof of readiness.

Follow the [repository checks](../../../docs/agents/session-protocol.md#mandatory-repository-checks) in the trusted checkout. Report gaps in live data.

Resolve owned failures on the current PR. Keep holds and review requirements intact. Never approve, bypass protection, delete a remote branch without explicit approval or close work solely because it is old. Verify the merged commit, its own CI and applicable delivery evidence separately. Report owners, next actions and remaining gaps.
