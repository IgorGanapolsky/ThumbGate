# Measuring Claude Code's value on ThumbGate

Source: Anthropic, "Understanding the business value of Claude Code" (IDC brief, 2026-12-03). Its advice, applied here:

1. **Decide what to measure before scaling usage.** We track four numbers every week with `npm run claude:value` (free; GitHub REST only):
   - merged PRs and the Claude-authored share,
   - median hours from PR open to merge (Claude vs. other),
   - reverts as a share of merged PRs (quality guard: speed that gets reverted is not value),
   - PRs labelled for Igor (`needs-igor` / `igor-review`), the human attention Claude's work still costs.
2. **Test the claims against our own numbers.** IDC reports a 46.7% developer time saving. We do not quote that for ThumbGate; we only report what the script measures.
3. **Give Claude Code the routine SDLC work; people keep direction.** Claude Code does code, PRs, tests and verification. Product direction, pricing and anything outward-facing stay with Igor. Non-code routine work (inbox, social, lead scouting) goes to the outside agents first (`.claude/skills/agent-fan-out/SKILL.md`), because Claude tokens are the scarce resource.
4. **Spend freed capacity on the backlog.** Zero open PRs/issues/alerts (`repo-zero-backlog`), then tech debt and deferred migrations.

The Claude Code analytics "Value" tab and contribution metrics are Team/Enterprise features, so we do not use them (no paid plans).

## Token hygiene for hooks

Every hook that prints context, or calls an LLM, on every prompt or turn spends tokens in every session. Rules:

- A hook that injects context must not inject the same block twice in a session (`scripts/egm-task-wrapper.js` dedupes per session).
- A Stop hook must not call an LLM unless its input changed (`scripts/meta-agent-loop.js` fingerprints the feedback log).
