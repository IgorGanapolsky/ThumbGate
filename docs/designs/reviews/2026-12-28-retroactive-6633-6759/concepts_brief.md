# Concepts Brief — Retroactive Design Review for #6633 & #6759 (Issue #6634)

- **Date:** 2026-12-28
- **Author:** Antigravity CTO (autonomous retroactive design review closing GitHub Issue #6634)
- **Scope:** Two commits that reached `main` without a stamped Elephant-Goldfish design doc:
  1. Commit `6b213f053fd34fb5af82e0ea683f44756b32b597` (`#6633`): `scripts/rotate-stripe-webhook-secret.js` (+47 lines, billing protected area) — delete already-disabled ThumbGate billing/legacy Stripe webhook endpoints before creating a replacement endpoint so Stripe's 16-endpoint account cap is not exhausted during rotation.
  2. Commit `b914a47bd64abd9b91888d01057d86215240e646` (`#6759`): `scripts/gate-blame.js` (+159 lines, gate-logic protected area) — pure-function causal attribution (`gateBlame`, `renderGateBlame`, `latestGateBlame`, `resolveGateBehaviorTags`) explaining why a gate fired using existing local audit logs and feedback signals, with secret redaction before truncation and no invented actor identity.

## Assumptions Recorded (Autonomous Run)
1. Both commits are already live on `main` and have passing unit tests (`tests/stripe-webhook-rotation.test.js` and `tests/gate-blame.test.js`). The goal of this retroactive design review is to inspect both designs critically via three fresh Goldfish reviewers, verify invariants and failure modes, document explicit trade-offs and boundaries, and either confirm the shipped implementation or surface concrete follow-up defects before closing Issue `#6634`.
2. Neither module is modified in this PR unless a Goldfish reviewer identifies a genuine Blocker defect requiring code changes.
3. All protected paths touched by `#6633` and `#6759` (`scripts/rotate-stripe-webhook-secret.js` and `scripts/gate-blame.js`) are named verbatim in the Files section so `design-review-gate.js` verifies coverage cleanly.

## Key Invariants to Validate
- **#6633 (`scripts/rotate-stripe-webhook-secret.js`):**
  - Never delete an `enabled` endpoint; only endpoints whose `status === 'disabled'` AND whose normalized URL matches `endpointUrl` or `LEGACY_ENDPOINT_URLS` are eligible.
  - Never delete unrelated Stripe webhook endpoints belonging to other products/environments.
  - Never modify `STRIPE_SECRET_KEY_ROTATED_AT` during webhook-secret rotation.
  - `DRY_RUN=true` must return `wouldDeleteEndpointIds` without performing any Stripe `DELETE`, `POST`, or GitHub secret mutation.
  - Redact `sk_live_`, `rk_live_`, and `whsec_` tokens from all error outputs.
- **#6759 (`scripts/gate-blame.js`):**
  - Pure functions over already-logged local event/feedback arrays; zero network calls, zero file I/O, zero mutation of enforcement decisions.
  - Positive (`up`) feedback NEVER relaxes or disables safety gates; `renderGateBlame` states this explicitly.
  - Actor identity is never invented (`null` / `'unattributed'` when absent).
  - Secret redaction (`scripts/secret-redaction.js#redactSecrets`) executes BEFORE 200-char excerpt truncation so secrets straddling the boundary cannot leak.
  - `decision: 'override'` records are excluded from deny/warn candidates in `latestGateBlame` and only annotate the denial they overrode.
