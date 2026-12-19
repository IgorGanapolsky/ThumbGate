---
name: thumbgate-unblock
description: Inspect a ThumbGate block and give the person the exact one-line override (or rewrite the command for a hard block). Runs read-only `npx thumbgate unblock` to see which gate or thumbs-down hold refused the call and what overrides are active. Agents cannot self-unblock; only the person grants an override or releases a hold. Catastrophic, secret and self-protect gates are never unblocked; for those it rewrites the command instead. Use when the user says "ThumbGate blocked me", "unblock this", "remove the block", "admin override", "clear the hold", or when a tool call was denied by a ThumbGate gate. Do NOT use to see block totals (use thumbgate-blocked), to list rules (use thumbgate-rules), or to approve an edit to a protected file (use thumbgate-protect).
---

# ThumbGate Unblock

A ThumbGate deny names its gate as `[GATE:<id>]`. Only the person can relax a ThumbGate rule — an
agent running `npx thumbgate unblock <gate>` to clear its own block is refused by
`tg-sec-agent-self-unblock`. This skill inspects blocks read-only and gives the person the exact
one-line override (or rewrites the command for a hard block). It wraps the `npx thumbgate unblock`
command and adds **no new logic**.

## Workflow

1. **Read the deny.** Take the gate id from `[GATE:<id>]` in the refusal. If there is none, run
   the read-only status command `npx thumbgate unblock` (or `npx thumbgate unblock --all` / `--help`)
   to list gates that refused calls in the last 7 days, active overrides with expiry, and any holds.
2. **Hard block?** If the gate is a catastrophic command, secret, money, outbound-send, or
   self-protect gate (`force-push`, `rm-rf-home-or-root`, `secret-*`, `tg-sec-agent-self-unblock`,
   etc.), it is never unblocked. Do not look for a way around it. Change the command so it no longer
   matches (see [references/hard-blocks.md](references/hard-blocks.md)) and retry. If the command
   truly must run as written (a force-push, say), stop and tell the person the branch, the SHA you
   expect on the remote and why; they run it in their own terminal.
3. **Hold?** A thumbs-down hold is the person's own objection, so you cannot clear it. Mark the
   step waiting, finish the rest, and tell the person which step is held: they say "go ahead" in
   chat or run `!npx thumbgate holds release` in their own terminal.
4. **Any other overridable gate:** Never run `npx thumbgate unblock <gate>` yourself — it will be
   refused. Instead, give the person the exact one-line override to type in chat:
   - Right after the block: `admin override, go ahead`
   - Or naming the gate explicitly (always works): `override <gate> for 1h: <one real sentence>`
   - Or in their own terminal (in Claude Code, prefix with `!`):
     `!npx thumbgate unblock <gate> --reason "<one real sentence>" --ttl 1h`
   - Or approve in the browser via `thumbgate dashboard --open`.
   Every override lasts at most 24 hours, names one gate, and is written to the audit log.
5. **Retry** the original call once after the person approves. If it is refused again by a different
   gate, repeat from step 1.
6. **Report** the gate, the override's expiry, and the retry result in one line.

## Example

Input: the agent's `Write` was refused with `[GATE:task-scope-required]` while strict mode is on.

Action: run read-only `npx thumbgate unblock` if you need context, then ask the person with the
exact override line:

> Blocked by `task-scope-required`. To allow this for 30m, reply:
> `override task-scope-required for 30m: owner asked for this fix without a scope lease`
> (or reply `admin override, go ahead`).

After the person replies, retry the `Write` and report:

> Person overrode `task-scope-required` until 4:12 PM (audited). Retried the write: it went through.

## Quality checklist

- [ ] I ran only read-only `npx thumbgate unblock` (never attempted to self-unblock a gate).
- [ ] I named the exact gate from the refusal, never a wildcard.
- [ ] I gave the person the exact `override <gate> for 1h: <reason>` line (and never tried to override a hard block).
- [ ] For a hard block, I changed the command instead of routing around the gate.
- [ ] After the person approved, I retried the original call and reported what happened.
