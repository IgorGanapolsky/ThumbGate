---
"thumbgate": patch
---

Harden `scripts/rotate-stripe-webhook-secret.js` (rollback newly created webhook on GitHub secret failure, 15s timeout, 404 delete idempotency, unified URL normalization, canonical secret redaction) and `scripts/gate-blame.js` (numeric timestamps, `behaviorTags`/`createdAt` support, fail-closed window, bounded override correlation, newline-safe 8-line output, no coarse `tool:*` cross-contamination) from retroactive Elephant-Goldfish design review closing Issue #6634.
