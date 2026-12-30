---
name: claude-api
description: Use when writing or editing ThumbGate code that calls Claude or the Anthropic API (scripts/llm-client.js and callers). Current model IDs, request rules, caching, streaming, token counting, batch.
---

# Claude API rules for ThumbGate

Condensed from Anthropic's `claude-api` skill (https://github.com/anthropics/skills/tree/main/skills/claude-api, Apache-2.0, see `LICENSE.txt` and `NOTICE.md` here). The upstream skill is the full reference; this file is ThumbGate's short version. Re-check upstream before changing any rule below, because API shapes drift.

## One door

All Claude calls go through `scripts/llm-client.js` (`callClaude`, `callClaudeJson`, `countClaudeTokens`). Do not add a second `@anthropic-ai/sdk` call site. Use the official SDK, never raw `fetch` against `api.anthropic.com`.

## Models (exact IDs, no date suffix)

| Use | `MODELS` key | ID | $/MTok in/out |
|---|---|---|---|
| High volume, lesson extraction, triage | `FAST` | `claude-haiku-5-5` | 0.10 / 0.50 |
| Everyday reasoning | `SMART` | `claude-sonnet-5-5` | 2 / 10 |
| Correctness over cost | `DEEP` | `claude-opus-5-5` | 4 / 20 |

Never write `claude-haiku-4-5-20251001`-style IDs in new code. Keep prices in `scripts/token-savings.js` in step with this table.

## Request rules that return a 400 on Claude 5.x

- No `temperature`, `top_p`, `top_k` (the client drops them for 5.x).
- No `thinking: {type: "disabled"}` and no `budget_tokens`. Use `effort` (`low` to `max`) in `output_config`; Haiku 5.5 and Opus 5.5 default to `medium`, so set it on purpose.
- No forced `tool_choice` `any` or `tool` on Opus 5.5, Sonnet 5.5, Fable/Mythos (the client downgrades to `auto`). Use `strict: true` tools or structured outputs for guaranteed JSON.
- No assistant prefill.

## Structured outputs

- Pass `schema` to `callClaudeJson` for any JSON the code parses (`objectSchema` closes each object). The client sends it as `output_config.format`. Still ask for the same shape in the prompt: gateway, Gemini and Z.ai calls ignore the schema.
- No `minimum`, `maximum` or other numeric limits, no `minItems` above 1, no `nullable`. Check ranges in code.
- From Claude 5.6 a reply can end with `stop_reason: "schema_enforcement_failed"` (HTTP 200, may be cut off). The client discards it, resends once, then returns `null`. Handle this before moving `MODELS` to 5.6. On Amazon Bedrock the same case is a 400. Source: https://claude.com/changelog/structured-outputs-v2

## Always

- Check `stop_reason`. `refusal` arrives as HTTP 200 with an empty answer; the client returns `null` and traces `outcome: refusal`. Callers must have a heuristic fallback.
- Stream when `max_tokens` is above 16000 (the client does this with `.finalMessage()`).
- Cache stable prefixes (`cache: true` puts `cache_control` on the system prompt). Verify with `usage.cache_read_input_tokens`; zero across repeats means something volatile (a timestamp, unsorted JSON) sits in the prefix.
- Count before you spend: `countClaudeTokens(options)` calls `messages.count_tokens`. Never use `tiktoken` for Claude.
- Parse tool inputs with `JSON.parse`, never string matching.
- Bulk, not latency-sensitive work (nightly lesson consolidation, evals) belongs on the Message Batches API at 50% cost. No ThumbGate script uses it yet.

## Honesty

Claims about cost or savings must use the table above and measured `usage` data, not estimates presented as measurements.
