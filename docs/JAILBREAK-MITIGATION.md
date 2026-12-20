# Jailbreak & Prompt-Injection Mitigation
Version: v1.0.0 — 2026-12-20

Source: Anthropic, Mitigate jailbreaks and prompt injections
(platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/mitigate-jailbreaks).

| Anthropic technique | ThumbGate implementation |
|---|---|
| Harmlessness screen (Haiku, structured output, refusal=harmful) | `harmlessnessScreenRequest` / `interpretScreenResponse` in `scripts/jailbreak-screen.js`; async only, never hot path |
| Input validation (known injection patterns) | `screenInput` — 12 patterns: ignore-previous, role hijack, developer mode, prompt leak, fake system turn, encoded instruction, guardrail bypass |
| Prompt engineering / refusal policy | `SYSTEM_POLICY` constant |
| Repeat offenders | `repeatOffenderAction`: warn → throttle (3) → block-and-notify (5) |
| Indirect: untrusted only in tool results, labelled source | `wrapUntrusted(content, sourceLabel)` JSON-encodes with provenance |
| Indirect: screen tool outputs | `screenInput(text, {source:'tool_result'})` → `untrusted-directive`, treat as data, never follow |
| Least privilege | Existing gate path; screen adds no new permissions |
| Red-team own agent | Jailbreak corpus in `tests/jailbreak-screen.test.js` (8 attacks, benign false-positive guards) |
| Continuous monitoring | Findings carry stable pattern IDs for logging/trend analysis |

False-positive rule: discussing jailbreaks ≠ attempting one; benign
"ignore the typo" passes. Unknown classifier result never defaults to allow
on harm — deterministic layer decides.
