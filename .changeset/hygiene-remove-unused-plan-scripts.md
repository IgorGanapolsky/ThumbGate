---
"thumbgate": patch
---

Remove 7 unused planning scripts from the npm bundle (agent-readiness-plan, ai-search-distribution, code-mode-mcp-plan, document-workflow-governance, model-access-eligibility, model-migration-readiness, otel-declarative-config); no caller in the CLI, hooks, server, docs or site.
