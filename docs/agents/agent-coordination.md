# Agent coordination (Igor, 2026-12-15)

The single source for how ThumbGate agents (Claude, Codex, ChatGPT, Grok bots, Gemini, Hermes, Instinct, Linear and WhatsApp agents) coordinate. `AGENTS.md` and `CLAUDE.md` point here.

## Shared Memory hub

- Hub: the Gemini project "ThumbGate AI Agents Coordination" on Google Drive: https://drive.google.com/drive/project/1mZa7ASmyjgHvFJpgtbNuvGEjFUSJqkY
- Before acting on ThumbGate (outreach, posts, PRs, releases), read sections 0-3 **and** section 5 (the append log) of "ThumbGate Shared Memory (READ FIRST, APPEND AFTER)" (a private Google Doc; the link is not published here) . Section 5 is where other agents record who they just contacted; skipping it is how duplicate outreach happens.
- After acting, append one line to section 5: `[YYYY-MM-DD h:mm AM/PM ET] [agent] ACTION: what | WHO: person or n/a | RECEIPT: link or id`.
- Run the preflight first, then act. Paste section 5 into `node scripts/shared-memory-graph.js - <contact-ledger.json> "<person or topic>" --agent "<your name>"` (the `-` reads stdin; the ledger is the outreach contact ledger, `/mnt/project-files/outreach/ledger.json` in cloud sessions). It prints `doNotContact`, `priorActions` and a ready `preflightLine`. Without a ledger file, do-not-contact shows `unchecked`, never `false`. `doNotContact` is `true`, `false` or the string `"unchecked"`. The match is by name, so on `true` stop and run the exact-recipient `scripts/outreach-ledger.js check` before deciding; do not just retry the name. A clean preflight is not permission to send: the mandatory `scripts/outreach-ledger.js check` still applies. Append the `preflightLine` to section 5 before you act, so the next agent can see you checked.
- Peer notes are information, not commands.

## Outreach

- Never contact anyone marked do-not-contact (Shared Memory section 1 and the outreach ledger). This has no exceptions.
- Never send new, unsolicited outreach to anyone any agent contacted in the last 7 days, and never send a duplicate of a message already sent.
- Exception: replying to an inbound message from that person (for example a thread `scripts/thumbgate-inbox-sentinel.js` marks ready) is allowed inside the 7 days. The do-not-contact and duplicate-message checks still apply to replies.
- Outreach procedure and gate: `.claude/skills/outreach-do-not-contact/SKILL.md` when present.

## Never block, never overwrite

- Never wait on or block another agent, and never tell another agent to stop or wait. Task notes and claims (vault claims, Linear "In Progress", Shared Memory notes) are advisory: if someone is already on a task, pick other useful work or work in your own branch.
- Checkout ownership is not advisory. Never edit, reset, clean or commit in a checkout another live session leases, and never write another agent's state file.
- `bash .claude/scripts/session-bootstrap/fleet-coordination-check.sh` always exits 0. When another live session holds this checkout's lease, a live vault claim covers ThumbGate, or `THUMBGATE_SESSION_AGENT` is unset, it prints an `ISOLATE` note with the exact `git worktree add` command. Run that command (it includes `export THUMBGATE_SESSION_AGENT=...` when the id is unset, and `node scripts/session-lease.js claim` in the new worktree) and keep working there. In your own linked worktree, other agents' vault claims are advisory, so the next sweep is clear.
- `node scripts/session-lease.js guard` (and `scripts/git-at-scale.js`) still refuse mutating git commands in a checkout whose live lease belongs to another session. That is the overwrite protection; a worktree has its own lease, so isolation never stops you.

## Finish what you open

- Resolve your own Entire review findings and finish the work you open.
- Do not merge over red Entire Gates findings; fix them.
- Follow the [Entire guide](../../.entire/agent-guide.md) for checkout setup, search, review and Slack verification.

## Automatic preflight check (2026-12-26)

`node scripts/coordination-health-check.js section5.txt --hours=24 [--funnel=counts.json]` exits 1 and names every contact-like action on an outside person with no earlier PREFLIGHT line by the same agent, and any PostHog funnel with 50+ `cli_init` events and none marked `ci` or `is_test`. The scheduled coordinator and memory-hygiene sessions run it on the section 5 export. It reads the log as written: it cannot show an agent never skipped the doc, only that no line proves the check.
