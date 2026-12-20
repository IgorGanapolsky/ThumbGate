# Consistency Policy

Version: v1.0.0 — 2026-12-20

Source: Anthropic, "Increase output consistency"
(platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/increase-consistency).

## Technique mapping

| Anthropic technique | ThumbGate application |
|---|---|
| Structured outputs for schema JSON | `VERDICT_SCHEMA` in `scripts/consistency-policy.js`; `parseVerdict` rejects prose/preamble |
| Precisely specify output format | JSON-only verdict: verdict/gate/reason/evidenceTier[/citation], `additionalProperties:false` |
| Prefill assistant turn | **Not used** — unsupported on Claude 4.6+; structured outputs / system prompt instead (per doc) |
| Constrain with examples | 3 few-shot verdict examples, all schema-validated in tests |
| Retrieval for contextual consistency | Ground verdicts in retrieved lessons only; else `evidenceTier: Unknown` |
| Chain prompts, single subtask | Gate prompt = one verdict only; classify/judge/draft are separate chained calls |
| System prompt sets role | `verdictPrompt()`: role + schema + examples + unknown rule |
| Temperature 0 (deterministic paths) | verdict/classify/judge = 0; draft = 0.3 |

## Deterministic settings table

| Task | Temp | Structured | Prefill | Few-shot | Max tokens |
|---|---|---|---|---|---|
| verdict | 0 | yes | no | 3 | 256 |
| classify | 0 | yes | no | 3 | 64 |
| judge | 0 | yes | no | 2 | 256 |
| draft | 0.3 | no | no | 1 | 1024 |

## Enforcement

- `validateVerdict`: enum verdict/tier, named gate on deny, Verified requires citation, no extra/missing fields.
- `parseVerdict`: strict JSON only — preamble is a consistency failure, not parsed around.
- Tests: `tests/consistency-policy.test.js`.
