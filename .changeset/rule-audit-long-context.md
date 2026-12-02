---
"thumbgate": minor
---

Add `thumbgate rule-audit`: one long-context pass over every learned rule (gates, claim rules, prevention rules, lessons) to find rules that conflict, can never fire, or duplicate each other. Report only, dry run by default (`--send` to call the model), secret- and PII-redacted before send, and findings naming rule ids that are not in the input are dropped. Uses SubQ Savant when `SUBQ_API_KEY` is set, or any OpenAI-compatible endpoint via `THUMBGATE_AUDIT_BASE_URL`, `THUMBGATE_AUDIT_API_KEY` and `THUMBGATE_AUDIT_MODEL`.
