---
name: thumbgate-unblock
description: Inspect a ThumbGate block and prepare an exact, audited unlock for the person. Uses read-only `npx thumbgate unblock` (default last 7 days, `--all` for all-time) and `--dry-run` to check whether a gate is overridable or a hard block, then gives the person the exact chat override phrase or terminal command. Catastrophic, secret, and self-protect gates are never unblocked; for those rewrite the command instead. Use when the user says "ThumbGate blocked me", "unblock this", "remove the block", "admin override", "clear the hold", or when a tool call was denied by a ThumbGate gate. Do NOT use to see block totals (use thumbgate-blocked), to list rules (use thumbgate-rules), or to approve an edit to a protected file (use thumbgate-protect).
---

# ThumbGate Unblock

A ThumbGate deny names its gate as `[GATE:<id>]`. By security policy (`tg-sec-agent-self-unblock`), an agent
cannot relax its own gate — only the person can grant a time-boxed override or release a hold. Agents can always
run read-only `npx thumbgate unblock` (`list`, `--all`, `--help`, `--dry-run`) to inspect blocks and prepare the
exact unlock for the person.

## Workflow

1. **Read the deny.** Take the gate id from `[GATE:<id>]` in the refusal. Run read-only
   `npx thumbgate unblock` (last 7 days by default; `--all` for all-time totals) to see recent blocks,
   active overrides with expiry timestamps, and any thumbs-down holds.
2. **Preview with `--dry-run`.** Run
   `npx thumbgate unblock <gate> --dry-run --reason "<one real sentence>" --ttl 30m`
   to verify whether `<gate>` is a hard block or overridable and generate the exact person-approval command.
3. **Hard block?** If `--dry-run` answers "never unblocked" (exit code 2), the gate is a catastrophic
   command, a secret, or ThumbGate's own guard (`tg-sec-agent-self-unblock`, `force-push`, etc.). Do not
   look for a way around it. Change the command so it no longer matches (see
   [references/hard-blocks.md](references/hard-blocks.md)) and retry. If the command truly must run as
   written, stop and tell the person the exact command and why so they can run it in their own terminal.
4. **Hold?** A thumbs-down hold is the person's own objection. Mark the step waiting, finish the rest, and
   tell the person which step is held: they say `"go ahead"` in chat or run `!npx thumbgate holds release`.
5. **Any other overridable gate:** Give the person the exact one-line unlock options from `--dry-run`:
   - In chat: `"admin override, go ahead"` or `"override <gate> for 1h: <reason>"`
   - In their terminal: `!npx thumbgate unblock <gate> --reason "<one real sentence>" --ttl 1h`
   - In the browser: `npx thumbgate dashboard --open`
   Every override lasts at most 24 hours, names one gate, and is written to the audit log.
6. **Retry** the original call once the person confirms, then report the gate, expiry, and retry result.

## Example

Input: the agent's `Write` was refused with `[GATE:task-scope-required]` while strict mode is on.

Action (read-only preview the agent can run directly):
`npx thumbgate unblock task-scope-required --dry-run --reason "owner asked for this fix without a scope lease" --ttl 30m`

Then present the exact unlock to the person (e.g. `"override task-scope-required for 30m: owner asked for this fix without a scope lease"` in chat or `!npx thumbgate unblock task-scope-required --reason "owner asked for this fix without a scope lease" --ttl 30m` in their terminal), and once they approve, retry the `Write`:

> Unblocked task-scope-required until 4:12 PM (audited). Retried the write: it went through.

## Quality checklist

- [ ] I named the exact gate from the refusal, never a wildcard.
- [ ] I used read-only `npx thumbgate unblock` / `--dry-run` to verify the gate before asking the person.
- [ ] I never tried to self-unblock a gate or override a catastrophic, secret, or self-protect gate.
- [ ] I gave the person the exact chat override phrase (`override <gate> for <ttl>: <reason>`) and terminal command.
- [ ] I retried the original call after approval and reported what happened.
