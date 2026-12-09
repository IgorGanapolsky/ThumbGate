# Seven-layer harness map

A popular prompt going around X (Mr. Claude, @claudeskills101, Dec 9 2026) describes a "7-layer harness" around Claude Code, built from Boris Cherny's workflow: plan, context, tools, checks and rules. This page is our own map of those seven layers onto what ThumbGate does today. No text from the post is copied, and we are not affiliated with its author.

The honest summary: ThumbGate covers the layers that must hold even when the model forgets. It does not run your plan or manage your context window.

| # | Layer | ThumbGate rail | Covered? |
|---|-------|----------------|----------|
| 1 | Plan first, checks written before the work | `goalContract` with `doneWhen` and `proveBy` ([GOAL_CONTRACTS.md](GOAL_CONTRACTS.md)) records the checks up front. ThumbGate does not enter plan mode for you. | Partly |
| 2 | Only the context each step needs | Lesson retrieval returns the few lessons that match the current action instead of the whole history. Context-window management itself stays with the agent. | Partly |
| 3 | Hooks and scripts for rules that must always hold | PreToolUse gates (`config/gates/*.json`, `npx thumbgate doctor` to check wiring). | Yes |
| 4 | Permissions that ask before publishing, sending or spending | Send, publish and spend checks warn or block before the call runs; `npx thumbgate unblock` is the audited override. | Yes |
| 5 | Verification with tests, type checks, screenshots | `npx thumbgate verify-stop` (opt-in, `.thumbgate/verify.json`) holds the Stop hook until your own checks pass. It runs the checks you list; it does not pick them. | Yes, for the checks you configure |
| 6 | Feedback that writes every mistake into CLAUDE.md | A thumbs-down becomes a lesson and a prevention rule. `npx thumbgate export-rules` writes the rules to `.claude/rules/thumbgate.md` or an AGENTS.md block so cloud agents see them. We write to a separate rules file, not into CLAUDE.md. | Yes |
| 7 | Completion checklist tied to real evidence | `require_evidence_for_claim` blocks "done", "fixed" or "shipped" until each `proveBy` action has been recorded with `track_action`. | Yes |

## What this does not claim

- The gate checks that evidence was recorded, not that the evidence is good.
- Layers 1 and 2 are the agent's job. ThumbGate only makes the plan's checks and the relevant lessons available.
- The post's prompt is not part of ThumbGate. If you use it, ThumbGate sits underneath as the enforcement layer for layers 3 to 7.

## Try it

```bash
npx thumbgate doctor          # are the hooks wired?
npx thumbgate ralph init      # opt-in verify-before-stop loop
npx thumbgate export-rules    # give cloud agents your learned rules
```
