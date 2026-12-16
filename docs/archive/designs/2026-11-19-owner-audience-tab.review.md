> **Implementation status:** Abandoned with its design (2026-11-19-owner-audience-tab.md): never built.
> Archived to docs/archive/designs/ on 2026-12-15 as a record of what was proposed, not a description of shipped behavior.

EGM verdict: GO (open blockers: 0)
EGM plugin: google/elephant-goldfish-model@d306fb1

# Goldfish review: an owner-only Audience tab: usage, attribution, location, people and bots

## Scope

Retroactive review, 2026-12-01, by a fresh-context Goldfish using the design critic persona and the feature spec standard. Read: this doc, `scripts/owner-telemetry.js`, `scripts/telemetry-analytics.js`, the SSO and IP handling in `src/api/server.js`, `public/privacy.html`, `Dockerfile`. The doc is a proposal and nothing in it is built, so this judges the design only. This file is a retroactive review. It is not a GO stamp for ThumbGate's design-review gate (`scripts/design-review-gate.js`).

## Drift

- `scripts/owner-geo.js`, `scripts/owner-audience.js`, `tests/owner-audience.test.js`: not built.
- `GET /v1/admin/audience`, `audience-identities.jsonl`, `THUMBGATE_AUDIENCE_SALT`, `ipHash`, `geoip-lite`: not built (no match in `src`, `scripts`, `Dockerfile`).
- Privacy page items (location, IP hash): not built (`public/privacy.html` has no such text).
- Prerequisites the doc names exist: `scanTelemetry` (`scripts/owner-telemetry.js:91`), `appendTelemetryEvent` (`scripts/telemetry-analytics.js:705`), `completeSsoSessionAndRedirect` (`src/api/server.js:6930`), visitor cookie `thumbgate_visitor_id` (`src/api/server.js:667`).
- "Alpine base image": differs, the image is `node:22-bookworm-slim` (`Dockerfile:4`).

## Critic findings

- Major: the client IP source ("the first address Railway's proxy appends") is vague and does not reuse the repo's rule of trusting `x-real-ip` only on Railway (`src/api/server.js:6432`). If built from the leftmost `X-Forwarded-For`, location and `ipHash` become caller controlled. Name the header before building.
- Major: joining sign-in email to a visitor's whole history plus city is profiling. The doc updates the privacy page but gives no legal basis or consent step for EU and UK visitors, and retention is "trims by size", not a time limit.
- Major: `geoip-lite` bundles MaxMind GeoLite data, which carries licence and attribution terms and goes stale when pinned to one version. No update or attribution plan.
- Nit: REQ-05 answers 403 to signed-out API calls, unlike the other admin APIs (404). Requested, but worth one line on why.
- Nit: the Evidence table is empty, as expected for an unbuilt proposal.

## Verdict reason

As a proposal it is sound: it has a clear problem, alternatives with reasons, requirements with checks, and a rollback. No finding blocks building, but the three Majors (IP source, legal basis and retention, GeoLite terms) should be settled in the doc before code is written. GO covers the design only, not any build.
