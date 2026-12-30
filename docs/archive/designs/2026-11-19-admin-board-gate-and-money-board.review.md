> **Implementation status:** Implemented. Evidence checked 2026-12-15: all 6 repo paths it names exist.

EGM verdict: NO-GO (open blockers: 1)
EGM plugin: google/elephant-goldfish-model@d306fb1

# Goldfish review: /admin redirects signed-out visitors, refuses non-owners with 403, and shows the money board

## Scope

Retroactive review, 2026-12-01, by a fresh-context Goldfish using the design critic persona and the feature spec standard. Read: this doc, the private-route gate and `/signin` in `src/api/server.js`, `collectMoney` and the summary projection in `scripts/owner-admin.js`, `package.json`. This file is a retroactive review. It is not a GO stamp for ThumbGate's design-review gate (`scripts/design-review-gate.js`).

## Drift

- Signed-out GET/HEAD of `/admin`, `/admin/`, `/admin.html` gets 302 to `/signin?next=%2Fadmin`: matches (`src/api/server.js:7826-7829`).
- Non-owner gets 403 `Forbidden` on every admin path, log line names the provider only: matches (`src/api/server.js:7821-7824`).
- Signed-out API keeps the private 404: matches (`src/api/server.js:7831`).
- `/signin` inline page with Google and Apple links: matches (`src/api/server.js:7018-7019`, `:11409`).
- `tests/admin-board.test.js` in `test:api`: matches (`package.json:1330`).
- `readSessionIdentity`: differs, shipped as `readSessionState` (`scripts/owner-admin.js:1323`).
- Money fields and 60 s cache: matches (`scripts/owner-admin.js:22`, `:859-893`).
- Revenue from the rolling billing summary with reconciliation status: differs. `revenueLast30Days` is summed from completed Checkout Sessions (`scripts/owner-admin.js:649-700`) and labelled "One-time checkout revenue" (`:1113`); renewals sit in a separate lane (`:735`).
- `next` on `/signin` is inert: differs. It is passed to SSO (`src/api/server.js:7018`) and honoured through `safeNextPath` (`:6552`).
- Not in the doc: fees, channels, churn, payment-to-access check, and owner alerts sent to a webhook or email every 15 minutes (`scripts/owner-admin.js:1196-1260`).

## Critic findings

- Blocker: the doc's revenue definition no longer matches the shipped money math. A reader trusting the doc would take revenue as reconciled and including renewals; it is neither. Update the doc or the code so they agree.
- Major: return-to-admin after sign-in shipped although the doc lists it out of scope. `safeNextPath` rejects off-site targets, so it looks safe, but it is undocumented.
- Major: background owner alert delivery (outbound webhook) shipped with no design or risk notes.
- Nit: Files changed omits `tests/sso-next-redirect.test.js` and `tests/admin-money-labels.test.js`, both in `test:api`.

## Verdict reason

The access gate (302, 403, 404) is built as designed and is sound. The money board, the doc's main new surface, has drifted in what "revenue" means and has grown alerting that no design covers. One blocker stays open until the doc describes what ships.
