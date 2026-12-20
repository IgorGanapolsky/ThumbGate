# ThumbGate for Claude Duet — connector packaging

Version: v0.1.0 — 2026-12-20

Duet is the supervisory layer over parallel Claude Code sessions; ThumbGate is
the deterministic policy gate underneath it. When a Duet-coordinated session
proposes a shell command, git push, production DB write, or external API
mutation, ThumbGate evaluates it locally against policy-as-code **before**
execution and returns allow / require-approval / deny with a reason the agent
can learn from.

- Manifest: `connector.json` (categories: Security, Governance, Developer Tools)
- Hosted MCP: https://thumbgate.ai/mcp
- Pricing: Free local wedge · Pro $19/mo ($149/yr) · Team $24/seat/mo (5–100 seats)
- Submission status: **prep complete, not submitted.** No public Duet directory
  submit URL was confirmed on 2026-12-20; submit in-product once the route is
  verified and the existing claude-directory security scan passes. Do not
  create duplicate listings (Dec 20 lesson: two ThumbGates + a stray gateway).
