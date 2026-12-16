> **Implementation status:** Implemented. Evidence checked 2026-12-15: all 3 repo paths it names exist.

EGM verdict: NO-GO (open blockers: 1)
EGM plugin: google/elephant-goldfish-model@d306fb1

# Goldfish review: Owner-only administration

## Scope

Retroactive review and drift check, 2026-12-01, by a fresh-context Goldfish using the design critic persona and the feature spec standard. Read: this doc, the prior review, `scripts/owner-admin.js`, the admin gate in `src/api/server.js`. This file is a retroactive review. It is not a GO stamp for ThumbGate's design-review gate (`scripts/design-review-gate.js`).

## Prior review

[docs/reviews/egm-owner-admin-2026-11-13.md](../reviews/egm-owner-admin-2026-11-13.md).

## Drift

- Early private dispatcher, GET and HEAD only, 405 for writes: matches (`src/api/server.js:7836`).
- Stripe resources including `subscription-items`, limit 1 to 100 default 25, prefixed cursors: matches (`scripts/owner-admin.js:19`, `:40-70`).
- 1 MiB response cap, two active collections, 429 when busy: matches (`scripts/owner-admin.js:18`, `:1292`).
- Every denied request gets the same 404 and `/admin` never redirects: differs. Signed-out page gets 302, non-owner gets 403 (`src/api/server.js:7821-7831`), per the later doc `2026-11-19-admin-board-gate-and-money-board.md`.
- Route registry of five sections: differs, eleven sections (`scripts/owner-admin.js:20`).
- "No global response cache": differs. Money 60 s, telemetry 60 s, summary snapshot 10 min, last-good values 5 min (`scripts/owner-admin.js:22`, `:436-438`, `collectMoney`).
- "Reuse `getBillingSummaryLive`; do not calculate a competing revenue metric from the paginated lists": differs. `collectMoney` sums revenue from listed Checkout Sessions (`scripts/owner-admin.js:649-700`) and the Money tab shows it first.
- Owner alerts posted to a webhook or email every 15 minutes (`scripts/owner-admin.js:1196-1260`, `src/api/server.js:7755`): not in the doc.

## Critic findings

- Blocker: the prior review's only Blocker (admin must not recompute revenue; billing owns classification) is open again. The headline revenue now comes from the admin's own sum over Checkout Sessions, outside the shared classified totals.
- Major: the access contract changed (302 and 403) and this doc still says 404 for everyone, with no link to the newer doc.
- Major: caches contradict "no global response cache" without a stated reason or staleness label rule.
- Major: a "read-only" admin now sends outbound alerts on a timer; that needs a design and risk note.
- Nit: build logs are mixed into the design text.

## Verdict reason

The read-only core shipped as designed. But the financial rule that review made a Blocker is broken by the later money board, and the doc no longer describes the access model or the sections. NO-GO until revenue comes from the shared billing totals or the doc records a reviewed decision to change that.
