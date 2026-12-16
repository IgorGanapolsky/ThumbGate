> **Implementation status:** Implemented. Evidence checked 2026-12-15: all 5 repo paths it names exist.

EGM verdict: GO (open blockers: 0)
EGM plugin: google/elephant-goldfish-model@d306fb1

# Goldfish review: create a Stripe Checkout Session only after a confirmed human click

## Scope

Retroactive review, 2026-12-01, by a fresh-context Goldfish using the design critic persona and the feature spec standard. Read: this doc, `scripts/checkout-human-gate.js`, the checkout and `/go/*` paths in `src/api/server.js`, `createCheckoutSession` in `scripts/billing.js`, `tests/checkout-human-gate.test.js`, `package.json`. This file is a retroactive review. It is not a GO stamp for ThumbGate's design-review gate (`scripts/design-review-gate.js`).

## Drift

- New module with `createTokenService`, `createBurstLimiter`, `clientIpKey`, `classifyUserAgentClass`, `buildClickMetadata`, `createHumanGate`: matches (`scripts/checkout-human-gate.js`).
- Token TTL 120 s, 2 per IP per 60 s, 60 per hour site-wide: matches (`scripts/checkout-human-gate.js:17-22`).
- IP key is `x-real-ip` only on Railway, else socket: matches (`scripts/checkout-human-gate.js:42-47`).
- Signing value fallback chain: matches (`src/api/server.js:137-145`).
- `POST /v1/checkout/click-token`, same-origin and browser only: matches (`src/api/server.js:11950-11973`).
- Confirm page: `isTrusted` gesture, `noscript` note, button disabled on submit: matches (`src/api/server.js:3364`, `:3285`, `:3402`).
- Pro slugs (`pro-direct`, `pro-annual`, `founding-100`, `operator-pro`) send non-admitted requests to `/checkout/pro`: matches (`src/api/server.js:3739`, `:3902-3935`).
- `createCheckoutSession` refuses without `humanClick.admitted`: matches (`scripts/billing.js:3732-3735`).
- REQ-10 session-create tests: matches (`tests/checkout-human-gate.test.js:738`, `:755`).
- REQ-11 grep prints 0: matches.
- REQ-12 registration: matches (`package.json:1122` and the `test` chain).
- Cloudflare worker gate: not built, a stated non-goal.

## Critic findings

- Major: burst and global limits are per instance and the instance count is still listed as unknown; no check was added to confirm one replica.
- Major: an admitted click that meets a Stripe error on `/checkout/pro` still goes to `checkoutFallbackUrl` (`src/api/server.js:10131`), which can open a session without our metadata. The doc reports it; nobody owns the follow-up.
- Nit: the 76 payment-link sessions keep coming until the links are deactivated in Stripe; the doc leaves that to the lead without a date.
- Nit: Evidence points to "the final report" for commit SHAs instead of listing them.

## Verdict reason

The design states its limits honestly (no defence against an IP-rotating script, JS required) and weighs real alternatives. The shipped code matches each requirement and named symbol. The open items are Majors that the doc already names.
