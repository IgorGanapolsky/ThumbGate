---
name: thumbgate-unblock
description: Diagnose a ThumbGate refusal, satisfy compliant prerequisites, and keep independent work moving without changing protections. Use when the user says "ThumbGate blocked me", "unblock this", "remove the block", "admin override", or "clear the hold". Do NOT use to see totals (thumbgate-blocked), list rules (thumbgate-rules), approve your own action, or clear a hold.
---

# ThumbGate Unblock

Use the refusal as the source of truth. This skill adds no new logic and does not approve the blocked step. The read-only `gate_stats` tool can corroborate aggregate activity; it cannot identify a missing gate or approve a specific action.

1. Record the exact gate from `[GATE:<id>]`, the action, and the reason. If the ID is absent, say it is missing; do not guess.
2. If the refusal gives a compliant prerequisite, satisfy it and retry only after the prerequisite changes. Otherwise leave the denied step untouched and continue unrelated work.
3. Hard denials remain denied. A thumbs-down hold stays in place until the person releases it. Do not use self-unblock commands or another tool, process, or agent to perform the denied action.
4. If the refusal identifies the action as approval-eligible and it is still needed, show the person the exact blocked action and why it is needed. Only the person can use the existing dashboard review. If there is no matching review item, do not promise that a generic approval phrase will find it.
5. Report whether the step was resolved, is waiting for human review, or remains denied. Do not claim an approval or retry happened without evidence.

See [Hard denials](references/hard-blocks.md).

## Example

Input: an eligible refusal names a gate and offers human review, but the person has not approved the action.

Action: report the exact blocked action, continue independent steps, and leave the denied action pending. Do not treat an aggregate count as approval.

## Quality checklist

- [ ] I named the exact denied action and gate, or said which detail was missing.
- [ ] I changed no policy and did not retry the same denied action through another route.
- [ ] I reported only a verified resolution, pending human review, or a standing denial.
