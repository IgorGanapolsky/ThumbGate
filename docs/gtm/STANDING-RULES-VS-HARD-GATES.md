# Standing rules vs hard gates

Version: v1.0.0 — 2026-12-20

Landing/outbound copy block (Karan Ahuja / Claude Duet steal). Truthful-claims
rules apply: no absolute "zero destructive actions" promises, no invented proof.

## Headline

**Standing rules are suggestions. Hard gates are enforcement.**

## Body

Proactive agents run on standing rules: "draft-only by default", "don't
auto-send", "ask before deleting". Those rules live in a prompt. Prompts drift
under context pressure, and every connector an agent can reach is a new
prompt-injection surface.

ThumbGate sits at the local pre-action layer. Before a shell command, git
push, production DB write, or external API mutation executes, a deterministic
policy check runs locally — same verdict, every harness (Claude Code, Grok
Build, Kiro, Codex, Gemini CLI), no LLM proxy latency, full audit trail of
what agents tried to run.

- **Probabilistic layer (Duet / standing rules):** judgment, prioritization,
  drafting. Great at deciding *what* to do.
- **Deterministic layer (ThumbGate / hard gates):** enforcement. Decides what
  is *allowed* to execute, regardless of what the prompt said.
- **Learning loop:** every thumbs-down becomes a proposed rule; confirmed
  rules stop the same class of mistake across the whole team.

## CTA

Free local gates for individual developers. Team policy sync + audit logs for
5–100 seat engineering teams: $24/seat/mo. Pro $19/mo.
