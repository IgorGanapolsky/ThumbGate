# Concepts brief: proposed checks

Autonomous brainstorm (no one available to answer questions; assumptions come from the repo and project memory).

## Ask

From the coordinator, 1 Dec 2026: design the pending-check approach as its own PR through the design review. The default approver is a later scheduled run that replay-backtests the proposed check (under 2% false blocks, no existing gate weakened). The person approving by hand stays optional, never required.

## What we learned from the earlier design

Four adversarial rounds rejected letting additive edits to `config/gates/*.json` through self-protect. The gate list is first-match-wins, so any appended entry can end evaluation early and hide later gates, post-list checks or the canonical second pass.

## Agreed concepts

- Proposals go to their own store (`proposed-checks.json`), never to `config/gates/`.
- Pending checks are not evaluated in the hook.
- Promotion reuses `lesson-to-check`'s replay: 30 days of transcript Bash calls, 50-call minimum, 2% bar, thumbs-down within 30 minutes marks a catch.
- Active checks run in a tail stage after every other check allowed, and only warn. "No weakened gate" then holds by construction.
- The "scheduled run" is the existing daily self-improve cycle.

## Assumptions

- "Promotes via `thumbgate protect`" from the ask is read as "promotes through an audited ThumbGate path". A self-granted protected-file approval is what auto mode refuses, so the cycle writes the store from inside node instead (see Alternative B).
- Bash only, because the corpus is Bash calls.
- Blocking stays out of scope (law 12: new gates warn first).
