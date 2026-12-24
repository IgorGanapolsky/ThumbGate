# Free recall on the hosted connector

*   **Author:** Claude (ThumbGate project, ChatGPT plugin thread)
*   **Status:** In Review
*   **Date:** 2026-12-24

## Problem

On the hosted connector (`https://thumbgate.ai/mcp`, used from Claude and soon ChatGPT) a free account may call only `capture_feedback`, `feedback_stats` and `feedback_summary`, with 2 captures a day (`scripts/free-account-key.js`, `FREE_ACCOUNT_TOOLS`, `FREE_DAILY_CAPTURES`). `recall` is refused with "recall needs Pro on a free account". A new free user can save lessons but cannot ask for them back by topic, which makes the first experience a note jar. OpenAI's plugin guidelines (section 5.1, read Dec 19) forbid a plugin from promoting upgrades or linking to a checkout page, so the plugin cannot lean on an upgrade pitch to make the free path worth using. The connector's refusal messages also end in `https://thumbgate.ai/pricing`, a page with checkout buttons.

## Plan

- Free accounts may call `recall` on the hosted connector, 3 successful calls per UTC day, reading only their own tenant store (the existing per-account data scope). Other tools stay as they are. Pro, operator and reviewer callers are unchanged.
- Count recalls in the same per-day usage file as captures, reserved before the call and given back if the call errors or returns `isError`, exactly as captures are today.
- Connector refusal messages no longer carry a link; they say the feature or daily limit is not on the account's plan. `thumbgate connect` (CLI output) keeps its pricing link.
- Public text: the pricing page and `public/llm-context.md` say recall is a Pro feature in the context of the local CLI tier, which stays true (the local tier and `scripts/rate-limiter.js` do not change). Each gets one added sentence saying that in the hosted Claude and ChatGPT connector a free account gets 3 recalls a day. `docs/connectors.html` states the connector's free tools and limits and is corrected to list recall and the limit.
- Prices, Pro limits, the local free tier and the 3 free tools stay as they are.

## Alternatives

- Let free accounts call `search_lessons` too: rejected, larger Pro give-away, no need for the first experience.
- Raise `feedback_summary`'s recent window for free: rejected; it returns the last items, not by topic.
- Keep recall Pro-only and rely on the summary: rejected; the summary is not a lookup by topic and Pro value would still be advertised inside OpenAI's plugin, which its rules forbid.
- Unlimited free recall: rejected; costs read capacity with no cap, and removes the only chat-side Pro difference.

## Files

- `scripts/free-account-key.js`
- `src/api/server.js`
- `tests/free-account-key.test.js`
- `public/pricing.html`
- `public/llm-context.md`
- `docs/connectors.html` (served at `/docs/connectors`)
- `.changeset/free-connector-recall.md`

## Goals

*   A free connector caller can run `recall` 3 times a day and gets a clear refusal on the 4th.
*   A free account can never read another account's lessons through `recall`.
*   Pro callers, operator keys and the reviewer key behave exactly as before.
*   No connector message links to a page with checkout buttons.
*   Public text that describes the hosted connector's free plan matches the server.

## Non-Goals

*   No price or Pro limit change. No change to the local (CLI) free tier.
*   No change to `search_lessons`, `retrieve_lessons`, `prevention_rules`.
*   No new endpoint and no change to who may sign in.

## Open Questions

*   **Does the recall result expose anything beyond the caller's tenant?** Tests must show the tenant data scope applies to `recall` for free callers (same path capture uses).

## Critical User Journeys (CUJs)

1. Given a free account that saved a lesson "reply too formal for customers", when it asks "recall formal replies" three times, then each returns its own lesson, and the fourth says the daily recall limit is used up and the limit resets tomorrow (no link).
2. Given two free accounts A and B, when B saves a lesson and A runs recall on the same words, then A sees none of B's lessons.
3. Given a Pro account, when it runs recall repeatedly, then it is never refused and no usage count is written for it.

## Detailed Implementation Plan

1. `scripts/free-account-key.js`: add `recall` to `FREE_ACCOUNT_TOOLS`; add `FREE_DAILY_RECALLS = 3`; usage entries become `{ day, captures, recalls }` (missing `recalls` reads as 0, so old files stay valid); `checkFreeAllowance` counts `recall` the same way it counts `capture_feedback` when `count: true` and returns a limit message without a link; `releaseFreeCapture` gains an optional `tool` argument (`'capture_feedback'` default) so a refused or failed recall gives its count back. The refusal for non-free tools becomes "<tool> is not on your plan." Keep `UPGRADE_NOTE` only for the CLI output in `connectCommand`.
2. `src/api/server.js` (tools/call, free branch): reserve for `recall` as for `capture_feedback` (`freeCaptureReservation` carries the tool name) and release on thrown error or `isError`. tools/list already filters by `FREE_ACCOUNT_TOOLS`, so recall appears for free callers with no other change.
3. `tests/free-account-key.test.js`: (a) free key lists and may call recall; 4th call refused and message has no `http`; (b) a failed recall does not spend the allowance; (c) account A's recall never returns B's lesson; (d) Pro key calls recall 5 times and no usage row is written; (e) a free key still cannot call `search_lessons`, `retrieve_lessons`, `prevention_rules`; (f) the old usage file shape (no `recalls`) is read as 0; (g) before-state check: `feedback_summary` on a free account returns what it saved (recorded in the PR body).
4. Public text: add one sentence about the connector's 3 free recalls a day to `public/pricing.html` (near the Free vs Pro table) and `public/llm-context.md` (near the Pro line), and correct `docs/connectors.html`. Do not change any line about the local tier. Run `tests/skill-pricing-claims.test.js` and `tests/funnel-invariants.test.js` (they assert the local tier's recall limit of 0, which must still pass).
5. Run `node --test` on the touched tests plus `tests/mcp-oauth-sso.test.js`, `tests/rate-limiter.test.js`, `tests/api-server.test.js`.

## Risks and mitigations

*   Read abuse by one person with many free keys: the existing 5 keys per hour per network limit applies; each key is capped at 3 recalls a day.
*   Public claims drift: step 4 and the two claim tests.
*   Usage file shape change: missing `recalls` is treated as 0.

## Accepted trade-offs

*   Chat-side recall stops being a Pro differentiator. Pro keeps unlimited saves, search, rules, exports and local enforcement.
