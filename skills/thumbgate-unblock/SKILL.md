---
name: thumbgate-unblock
description: Diagnose a ThumbGate block and give the person the exact command to clear it. Lists recent blocks (last 7 days by default), thumbs-down holds, and active overrides with `npx thumbgate unblock`, verifies whether a gate is overridable (`--dry-run`), and hands the person the exact chat or terminal override command. Catastrophic, secret, money, outbound-send and self-protect gates are never unblocked; for those it rewrites the command instead. Use when the user says "ThumbGate blocked me", "unblock this", "remove the block", "admin override", "clear the hold", or when a tool call was denied by a ThumbGate gate. Do NOT use to see block totals (use thumbgate-blocked), to list rules (use thumbgate-rules), or to approve an edit to a protected file (use thumbgate-protect).
---

# ThumbGate Unblock

A ThumbGate deny names its gate as `[GATE:<id>]`. Only the person can relax a ThumbGate rule — an
agent running `npx thumbgate unblock <gate>` to clear its own block is refused by
`tg-sec-agent-self-unblock`. This skill inspects the block read-only, identifies the right path, and
hands the person the exact working override command so the retry passes. It wraps the
`npx thumbgate unblock` command and adds **no new logic**.

## Workflow

1. **Read the deny (read-only).** Take the gate id from `[GATE:<id>]` in the refusal. If there is
   none — or to check active grants and recent blocks — run `npx thumbgate unblock` (default: last
   7 days; pass `--all` for all-time, `--help` for usage, or `<gate> --dry-run` to check whether a
   gate is overridable). These read-only checks never mutate rules and are allowed for agents.
2. **Hard block?** If `npx thumbgate unblock <gate> --dry-run` answers "never unblocked" (exit code
   2), the gate is a catastrophic command, a secret, money, outbound send, or the guard itself. Do
   not look for a way around it. Change the command so it no longer matches (see
   [references/hard-blocks.md](references/hard-blocks.md)) and retry. If the command truly must run
   as written (a force-push, say), stop and tell the person the branch, the SHA you expect on the
   remote and why; they run it in their own terminal (in Claude Code, type `!` before the command).
3. **Hold?** A thumbs-down hold is the person's own objection, so an agent cannot clear it. Mark the
   step waiting, finish the rest, and tell the person which step is held: they say `"go ahead"` in
   chat or run `!npx thumbgate holds release` in their own terminal.
4. **Any other overridable gate:** Do **not** run `npx thumbgate unblock <gate>` as an agent (it
   will be refused by `tg-sec-agent-self-unblock`). Tell the person which gate fired and why, and
   give them the exact working one-line command:
   - **In chat (fastest):** `override <gate> for 1h: <reason>` (or `admin override, go ahead` right
     after the block)
   - **In their terminal (Claude Code `!` prefix):** `!npx thumbgate unblock <gate> --reason "<one real sentence>" --ttl 1h`
   - **In the browser:** `thumbgate dashboard --open`
   Every override is time-boxed (default 1h, max 24h), names one gate, and is recorded in the audit log.
5. **Retry** the original call once after the person grants the override. If it is refused again by
   a different gate, repeat from step 1.
6. **Report** the gate, the override's expiry, and the retry result in one line.

## Example

Input: the agent's `Write` was refused with `[GATE:task-scope-required]` while strict mode is on.

Action: inspect with `npx thumbgate unblock task-scope-required --dry-run`, then tell the person:

> Blocked by `task-scope-required`. Reply `override task-scope-required for 30m: owner asked for this fix without a scope lease` (or run `!npx thumbgate unblock task-scope-required --reason "owner asked for this fix without a scope lease" --ttl 30m`), and I will retry the write.

After the person authorizes it, retry the `Write`:

> Override active for `task-scope-required` until 16:12 UTC (audited). Retried the write: it went through.

## Quality checklist

- [ ] I inspected read-only (`npx thumbgate unblock` / `--dry-run`) and never ran a mutating `thumbgate unblock <gate>` as an agent.
- [ ] I named the exact gate from the refusal, never a wildcard, and included the exact `override <gate> for 1h: <reason>` line.
- [ ] I never asked to override a catastrophic, secret, money, outbound-send or self-protect gate; I changed the command instead.
- [ ] After the person authorized the override, I retried the original call and reported what happened.
- [ ] I added no new logic, only wrapped `npx thumbgate unblock`.
