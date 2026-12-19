---
name: thumbgate-unblock
description: Diagnose a ThumbGate refusal and continue without changing protection. Identify the exact gate and denied action, satisfy supported prerequisites, or surface an eligible action for the person's review. Agents cannot grant overrides or release holds. For block totals use thumbgate-blocked; for rule inspection use thumbgate-rules.
---

# ThumbGate Unblock

Use the refusal as the source of truth. This skill diagnoses a blocked step; it does not approve it.

1. Record the exact gate from `[GATE:<id>]`, the action, and the reason. If the ID is absent, say it is missing; do not guess.
2. If the refusal gives a compliant prerequisite, satisfy it and retry only after the prerequisite changes. Otherwise leave the denied step untouched and continue unrelated work.
3. Hard denials remain denied. A thumbs-down hold stays in place until the person releases it. Do not use self-unblock commands or another tool, process, or agent to perform the denied action.
4. If the refusal identifies the action as approval-eligible and it is still needed, show the person the exact blocked action and why it is needed. Only the person can use the existing dashboard review. If there is no matching review item, do not promise that a generic approval phrase will find it.
5. Report whether the step was resolved, is waiting for human review, or remains denied. Do not claim an approval or retry happened without evidence.

See [Hard denials](references/hard-blocks.md).
