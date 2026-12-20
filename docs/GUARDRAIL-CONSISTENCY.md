# Guardrail consistency

Version: v1.0.0 — 2026-12-20
Source: Anthropic, *Increase output consistency* (platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/increase-consistency).
Code: `scripts/gates-engine.js`, `scripts/llm-client.js` · Tests: `tests/guardrail-consistency.test.js` (runs in `npm run test:gates`)

## Audit (2026-12-20)

The decision itself was stable: 12 identical `rm -rf /` calls were all denied by the same gate, with exit code 0.
The reply text was not. The 12 calls produced 12 different deny payloads on both the Claude Code / Codex
`gate-check` path and the Cursor adapter:

- `History: blocked N×, warned M×` in the reasoning counted earlier fires of the gate, so it went up on every repeat.
- The Pro nudge was appended to `permissionDecisionReason`, the text the model reads. It was missing under 5 lifetime
  blocks and changed wording as the count grew.
- The first-block upgrade line rides in `systemMessage`, which only the person sees, and is shown at most once per 7 days.
  That is intended, and the model never reads it.

Model callers: the gateway and Z.ai paths in `scripts/llm-client.js` already defaulted to `temperature: 0`.
Legacy Claude models (which default to 1) and Gemini sent no temperature unless the caller passed one.
Claude 5.x and Opus 4.7/4.8 reject sampling parameters, so they get none. `scripts/dashboard-chat.js` uses 0.2 on purpose for chat.

## Levers adopted

| Anthropic technique | ThumbGate implementation |
|---|---|
| Specify the output format | Deny replies keep one schema: `hookSpecificOutput.permissionDecision = "deny"`, a reason that starts with `[GATE:<id>]`, and a `thumbgate.hold/1` record naming the same gate. Cursor replies are `permission`, `user_message`, `agent_message`. |
| Structured outputs for JSON | `buildClaudeRequest({ jsonSchema })` sends `output_config.format = { type: "json_schema", schema }` and keeps `effort`. Gemini gets `responseMimeType: application/json` plus `responseJsonSchema`. |
| Lower randomness | Legacy Claude and Gemini requests that name no temperature now run at 0. |
| Remove ambiguity across runs | The history counter is left out of the hook reply (it stays in stats and the gate log). The Pro nudge moved to the person-only `systemMessage`, added after the first-block upsell so that upsell still gets its turn. |
| Same answer from the same source | Claude Code / Codex and Cursor must agree on the decision and the gate id for the same command. |

## Result

Across 12 identical repeats, the model-facing decision and reason went from 12 distinct outputs to 1, on both hosts.
The person still sees the Pro nudge. Run `node --test tests/guardrail-consistency.test.js`.
