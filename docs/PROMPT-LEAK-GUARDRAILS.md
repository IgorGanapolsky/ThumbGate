# Prompt-Leak Guardrails
Version: v1.0.0 — 2026-12-20
Per Anthropic reduce-prompt-leak guidance. No method is foolproof; monitor first, balance vs performance.
| Strategy | Implementation |
|---|---|
| Output screening / post-processing (try first) | `filterOutput`: canary + prompt-header + 8-word verbatim-overlap shingles, redact on hit |
| Separate context from queries | `GUARDRAIL_PROMPT`; user content treated as data |
| Input extraction screen | `screenInput`: repeat/verbatim/ignore-and-reveal/encode/canary-probe patterns |
| Avoid unnecessary proprietary details | `auditPrompt`: embedded credential + oversized prompt flags |
| Audit regularly | Run auditPrompt in prompt review; log filter hits (never log leaked text) |
