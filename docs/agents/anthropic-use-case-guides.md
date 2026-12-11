# Anthropic use-case guides applied to ThumbGate

Source: https://platform.claude.com/docs/en/about-claude/use-case-guides/overview (ticket routing, customer support agent, content moderation, legal summarization, commerce agents), read 2026-12-10. This page records what we took from each and what is not built. It claims no results.

| Guide | Idea we took | Where it lands | Status |
|---|---|---|---|
| Ticket routing | Classify by intent before urgency. Judge intent over emotion, read implicit requests, rank multi-issue messages, measure accuracy (guide target: 95%) on a labeled set. | Agent SOP rules U1 and U6 (email and lead triage). | Process rule. No classifier code shipped. |
| Customer support agent | Guardrails: no contractual commitments, facts only from tool results or citations, strip PII, no competitor mentions, escalation path. | Agent SOP rule U2 (reply agents). | Process rule. |
| Content moderation | Policy as a category list, JSON verdict with explanation, cheapest model that passes an eval, batch non-urgent items. | Same shape as gate verdicts in ThumbGate (rule, reason, verdict). Agent SOP rule U3. | Idea only. Gates stay deterministic; an LLM-assisted borderline classifier would need a design review. |
| Legal summarization | Fixed extraction template, quotes from the source, chunk then merge for long documents, human review. | Agent SOP rule U4 (NDAs, partner agreements). | Process rule. |
| Commerce agents | Harness-enforced safety: changes are staged with an ID, guardrails run at stage and at apply, approval happens outside the conversation, no tool can move money. | Matches ThumbGate's pre-action gate model; use as an explainer when we write about why prompts alone are not enforcement. | Positioning only. |

## Open follow-ups

- A warn-only gate that flags retired Claude model IDs and parameters the API now rejects in agent-written code. Touches gate logic, so it needs `/design-review` first.
- A Message Batches helper for nightly lesson consolidation (50% cost). No caller is a clear fit yet.
