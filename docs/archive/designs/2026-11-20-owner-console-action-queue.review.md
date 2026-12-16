> **Implementation status:** Abandoned with its design (2026-11-20-owner-console-action-queue.md): never built.
> Archived to docs/archive/designs/ on 2026-12-15 as a record of what was proposed, not a description of shipped behavior.

EGM verdict: NO-GO (open blockers: 1)
EGM plugin: google/elephant-goldfish-model@d306fb1

# Goldfish review: an owner-console action queue, so two agents never repeat the same fix

## Scope

Retroactive review, 2026-12-01, by a fresh-context Goldfish using the design critic persona and the feature spec standard. Read: this doc, `parseAdminRoute` and `readSessionState` in `scripts/owner-admin.js`, the admin gate in `src/api/server.js`. The doc says nothing is built, so this judges the design only. This file is a retroactive review. It is not a GO stamp for ThumbGate's design-review gate (`scripts/design-review-gate.js`).

## Drift

- `scripts/owner-actions.js`, `tests/owner-actions.test.js`: not built.
- `/v1/admin/actions` routes, `actions.jsonl`, `Idempotency-Key` handling for admin: not built.
- Console stays read-only, 405 for non-GET/HEAD: matches (`src/api/server.js:7836`).

## Critic findings

- Blocker: the queue exists for agents, but the only way to write is the owner's Google or Apple browser session. API-key sessions count as non-owner and get 403 (`scripts/owner-admin.js:120-122`, `src/api/server.js:7821-7824`). Agents have no way to call it, and `claim.by` is caller-typed text, so any caller can claim as any name. Define how an agent authenticates and how its identity is bound to the claim.
- Major: `windowStart` in the record id is never defined (length, alignment), so "the same finding in the same window" cannot be tested.
- Major: `measuredResult.before` has no stated source; the doc says values are read at write time, which gives `after` only.
- Major: where `Idempotency-Key` responses are stored and for how long is unstated.
- Major: the compare-and-set relies on a single-writer file lock. With more than one app instance on separate disks it is not atomic; the instance count is unknown in other designs here.
- Major: cookie-authenticated POST endpoints need an `Origin` check; the doc names none (SameSite Lax helps but is not stated as the control).
- Nit: "a size cap with a visible log full error" has no number.

## Verdict reason

The goals and alternatives are clear and the doc keeps the console read-only until review, which is right. But the core user of the queue, an agent, cannot reach it under the auth model the doc reuses, and claims are not tied to a verified identity. That must be designed before building.
