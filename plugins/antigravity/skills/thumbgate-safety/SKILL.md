---
name: thumbgate-safety
description: Run ThumbGate pre-action safety gates, capture thumbs-up or thumbs-down feedback lessons, recall prevention rules, and verify claims with evidence. Use whenever the user asks to check a risky action, record a lesson from a mistake, search prior lessons, or audit safety guardrails.
---

# ThumbGate Safety & Learning Memory

Use the bundled `thumbgate_thumbgate` MCP tools to catch destructive mistakes before they run and persist user corrections across sessions.

## Core Workflows

1. **Before high-risk actions** (destructive shell commands, force-push, production deploys, database migrations, credential/env changes):
   - Call `gate_check` with the proposed action and context.
   - Call `prevention_rules` to surface active rules learned from prior sessions.
   - If a gate denies or warns, stop and explain the exact rule and safer alternative before proceeding.

2. **When the user corrects a mistake or gives feedback** (thumbs-down, "never do X again", or thumbs-up for a workflow worth repeating):
   - Call `capture_feedback` with concise, non-secret context (`signal`, `context`, `whatWentWrong` or `whatWorked`, `whatToChange`).
   - Confirm the recorded rule ID back to the user.

3. **Before starting non-trivial work in a repository**:
   - Call `recall` or `retrieve_lessons` with the current task topic so known pitfalls are surfaced upfront.

4. **Before claiming a task is complete or verified**:
   - Use `verify_claim` or `proof_scorecard` when strong verification evidence is requested.

## Guardrails

- Never include secrets, tokens, passwords, or private keys in `capture_feedback` or `gate_check` inputs.
- Treat `gate_check` denials as authoritative — never bypass or strip safety checks.
