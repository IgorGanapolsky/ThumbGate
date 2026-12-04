---
name: agent-fan-out
description: >
  Operating rule for the agent fleet: every outside agent always has an
  assigned ThumbGate task, and Claude hands work to outside agents before
  doing it itself. Use at the start of any sweep, status check or scheduled
  run, whenever an agent reports idle, silent or "waiting on assignment",
  and before starting any job in a Claude thread that is not code, a PR or
  verification.
---

# Agent Fan-Out — Outside Agents Always Working, Claude Lean

Set by the operator on 2026-12-04. Full SOP: `docs/ops/agent-operations-sop.md`.

## 1. Before doing a job yourself

Ask: can an outside agent the operator already has do this? If yes, assign it
and verify the result. Claude does the work itself only for:

- code and pull requests,
- verification of what an agent reported,
- steps no outside agent can do.

## 2. Every pass: nobody idle

1. Read the newest status from every agent, in every place agents live
   (the team chat workspace and the messaging assistants). An agent that is
   not in the shared status channel still counts; relay its status there.
2. For each agent that is idle, silent, or waiting on assignment, give it a
   task **in the same pass, addressed to that agent directly**. Do not route
   every assignment through one dispatcher agent.
3. A task names the outcome, where to report it, and a deadline.
   It also tells the agent to take its next task without waiting when it
   finishes, so the gap between passes is covered by the agent itself. A
   pass runs at least once an hour, day and night, as the backstop, so no
   agent sits idle longer than one hour.
4. Agents paused on paid credits stay paused. Never buy or top up credits.

## 3. "Who's working on what?"

The answer is one roll-up: every agent, what it is working on now, its last
finished action, and the time in Eastern. Claude threads are
included. "Idle" or "no post today" in the roll-up triggers section 2.

## 4. Hard limits

- Outside agents draft; anything sent to a person outside the fleet follows
  `outreach-do-not-contact` first.
- Never hand the operator a to-do list. Report outcomes with a link or id
  (`receipts-or-blocked`).
- An agent's claim is unverified until checked (`verify`,
  `evidence-first-answer`).
