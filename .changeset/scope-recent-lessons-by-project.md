---
"thumbgate": patch
---

Scope `buildRecentCorrectiveActionsContext` and synchronous `runCore` lesson retrieval in `scripts/gates-engine.js` to the active call's project (`cwd` / `projectKey`), preventing recent lessons from unrelated projects (such as Dayglass) from bleeding into another repo's session.
