# Wolf at the Door — homepage section (copy variant)

Version: v1.0.0 — 2026-12-20

> Original copy. Framing adapted from the "wolf at the door" idea Igor supplied
> 2026-12-20; no text copied from the source PDF.

## Section copy

### The wolf isn't the model. It's the repeat.

Every team running a coding agent knows the sound at the door: the same
correction, made again in a fresh session. The migration pointed at prod.
The force-push you already said no to. The secret pasted where it never
belongs.

You don't lack intelligence on the team. You lack bandwidth to stand guard
over every tool call, every session, forever. Focus is the scarce resource —
and babysitting an agent burns it.

**ThumbGate turns one correction into a standing guard.**

Thumbs-down a command once — "Wrong DB, that was prod" — and ThumbGate
compiles that feedback into a deterministic pre-action gate. The next match
is caught before it runs, not explained after the incident. No retraining,
no prompt that drifts after compaction, no manual regex surgery in config
files.

- **Learn from chat, enforce in code.** Natural-language feedback becomes a
  PreToolUse check, not advisory context the model can forget.
- **Local-first.** Rules live with your repo; enforcement happens on your
  machine, before the command executes.
- **Honest by design.** ThumbGate publishes what it catches and what it
  misses. It does not retrain the model, and it says so.

### Start in one command

```bash
claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate
```

Free to start. Pro is $19/mo when your rule pack outgrows one developer —
shared guardrails, receipts, and cross-repo memory for the team.

**Close the door once. Stop paying the same correction twice.**

## Placement notes

- Slot below the hero install card, above the CLAUDE.md comparison.
- A/B against current hero subhead; success metric = plugin installs per
  1,000 sessions, not clicks.
- Do not add pilot pricing here (request-only per Igor decision A).
