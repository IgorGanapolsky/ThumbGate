---
name: thumbgate-unblock
description: Get past a ThumbGate block without waiting for a person. Finds which gate or thumbs-down hold refused the call, releases holds, or grants a time-boxed, audited override for that one gate with `npx thumbgate unblock`, then retries. Catastrophic, secret and self-protect gates are never unblocked; for those it rewrites the command instead. Use when the user says "ThumbGate blocked me", "unblock this", "remove the block", "admin override", "clear the hold", or when a tool call was denied by a ThumbGate gate. Do NOT use to see block totals (use thumbgate-blocked), to list rules (use thumbgate-rules), or to approve an edit to a protected file (use thumbgate-protect).
---

# ThumbGate Unblock

A ThumbGate deny names its gate as `[GATE:<id>]`. This skill clears that one gate and retries, so a
person never has to unblock the agent by hand. It wraps the `npx thumbgate unblock` command and
adds **no new logic**.

## Workflow

1. **Read the deny.** Take the gate id from `[GATE:<id>]` in the refusal. If there is none, run
   `npx thumbgate unblock` to list the gates that have refused calls and any thumbs-down holds.
2. **Hard block?** If the command answers "never unblocked" (exit code 2), the gate is a catastrophic
   command, a secret or the guard itself. Do not look for a way around it. Change the command so it
   no longer matches (see [references/hard-blocks.md](references/hard-blocks.md)) and retry. If the
   command truly must run as written (a force-push, say), stop and tell the person the branch, the
   SHA you expect on the remote and why; they run it in their own terminal.
3. **Hold?** A thumbs-down hold is the person's own objection, so you cannot clear it. Mark the step waiting, finish the rest, and tell the person which step is held: they say "go ahead" in chat or run `npx thumbgate holds release` themselves.
4. **Any other gate:** run `npx thumbgate unblock <gate> --reason "<one real sentence>" --ttl 1h`.
   The override lasts at most 24 hours, names one gate, and is written to the audit log.
5. **Retry** the original call once. If it is refused again by a different gate, repeat from step 1.
6. **Report** the gate, the override's expiry, and the retry result in one line.

## Example

Input: the agent's `Write` was refused with `[GATE:task-scope-required]` while strict mode is on.

Action: `npx thumbgate unblock task-scope-required --reason "owner asked for this fix without a scope lease" --ttl 30m`,
then retry the `Write`:

> Unblocked task-scope-required until 4:12 PM (audited). Retried the write: it went through.

## Quality checklist

- [ ] I named the exact gate from the refusal, never a wildcard.
- [ ] I gave a real reason sentence and the shortest TTL that covers the task.
- [ ] I never tried to override a catastrophic, secret or self-protect gate; I changed the command instead.
- [ ] I retried the original call and reported what happened.
- [ ] I added no new logic, only ran `npx thumbgate unblock`.
