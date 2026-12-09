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

## Code Mode (experimental, off by default): verdict 2026-12-09

Source: official docs, https://code.claude.com/docs/en/code-mode (Claude Code v2.1.323+). Claude writes one JavaScript snippet that chains several tool calls and returns only the part it needs, so fewer tool results land in context. Enable with `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` in the shell or in **user** `~/.claude/settings.json` `env`. Claude Code ignores it in a project's settings, so this repo cannot turn it on for anyone.

Savings are only claimed by one XDA test (Opus 5.5, Pro plan): 30% cheaper on a 27-call connector job (the "1.4x"), 18% cheaper on 18 calls, but 10% MORE expensive on a code-search task. Few runs, one author, not reproduced by us. Anthropic publishes no savings number.

Where it fits: interactive terminal sessions with many MCP or connector calls. It does not run in cloud sessions, the Desktop app or VS Code, so our scheduled tasks and project threads cannot use it. Leave it off for ordinary code work.

ThumbGate caveat (this product is PreToolUse hooks): calls made from code still hit `PreToolUse` hooks under their normal names, but a hook that times out refuses the call unless it sets `"onFailure": "continue"`, and the classifier in auto mode reviews the code, not each call. Gate rules that match command text may see `cd 'app' && git push`. Test one gate in a Code Mode session before relying on it.

Igor's machines (not the ECI Mac): to try it, add `"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE": "1"` to `~/.claude/settings.json` `env`, compare `/usage` on one MCP-heavy job with and without, keep it only if it is cheaper. Resume Code Mode sessions only with the variable still set.
