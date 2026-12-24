# Free recall on the hosted connector

*   **Author:** Claude (ThumbGate project, ChatGPT plugin thread). Requested by Igor Ganapolsky (owner); coordinator decision 2026-12-24.
*   **Status:** In Review
*   **Date:** 2026-12-24

## Overview

ThumbGate's hosted connector (`https://thumbgate.ai/mcp`, added by users to Claude and soon ChatGPT) gives each signed-in account its own private lesson store. Free accounts today can save lessons and read counts, but cannot ask for them back by topic. This design lets a free account run the `recall` tool 3 times per UTC day against its own store.

Terms used below:
*   **Free account / free caller**: a connector caller whose plan is free: a key made by `thumbgate connect` (plan `free`), or a signed-in email with no paid key (`resolveConnectorCaller` in `src/api/server.js` returns `free: true`).
*   **Pro, operator, reviewer callers**: a paid key or an email linked to one; a server-level operator or admin key; the reviewer key. None of them pass through the free branch.
*   **Own store (tenant store)**: the per-account data directory the server selects for every account call (`withDataScope({ kind: 'tenant', ... })`). All reads and writes of an account call happen inside it.
*   **Recall**: the MCP tool `recall` (`buildRecallResponse` in `adapters/mcp/server-stdio.js`). It takes `query`, `limit` and `repoPath`, builds a context pack from the caller's own saved lessons and related items, and returns up to `limit` (default 5) titled items as text. It is a keyword and score lookup by topic. `search_lessons` and `retrieve_lessons` are different tools with richer search; they stay Pro-only.

## Problem

On the connector a free account may call only `capture_feedback`, `feedback_stats` and `feedback_summary`, with 2 captures a day (`scripts/free-account-key.js`: `FREE_ACCOUNT_TOOLS`, `FREE_DAILY_CAPTURES`). `recall` is refused with a Pro message and a `/pricing` link. A new free user can save lessons and see a summary of the most recent ones (`feedback_summary` returns recent entries, 20 by default), but cannot look anything up by topic, so the first experience is a note jar.

OpenAI's plugin guidelines (https://developers.openai.com/plugins/app-guidelines.md, section 5.1, stored copy read 2026-12-19) say a plugin must not promote upgrades or link directly to a checkout or other transactional page, and may explain that a feature is not on the user's plan and link to an informational page about plans. `/pricing` has checkout buttons. So the free path has to be useful on its own, and no connector text may link to `/pricing`.

Two more facts found in review of the code:
*   Today, a free caller's `recall` that passed the server check would still carry a checkout link: `buildRecallResponse` calls `checkLimit('recall')`, which refuses free-tier contexts (limit 0), and then appends "Pro pack: https://thumbgate.ai/checkout/pro" to the result text.
*   `recall` is not a pure read: it builds a context pack inside the caller's own store and appends to that store's provenance log and semantic cache (`scripts/contextfs.js`). These files stay in the caller's own store; no lesson, rule or other account's data is changed.

## Goals

*   A free connector caller can run `recall` 3 times per UTC day and gets a clear refusal on the 4th.
*   Recall for a free account reads only that account's own store. It never changes lessons or rules and never touches another account's data. Its only writes are the caller's own tenant-local provenance and cache entries (declared here) and the usage counter.
*   Nothing a free caller receives from the connector (refusals and recall results) contains a link to a page with checkout buttons.
*   Pro, operator and reviewer callers behave as they do today.
*   Public text about the connector's free plan matches the server.

## Non-Goals

*   No price or Pro limit change. No change to the local CLI free tier (`scripts/rate-limiter.js` keeps `recall: 0` for local installs and the CLI paywall text).
*   No change to `search_lessons`, `retrieve_lessons`, `prevention_rules`.
*   No new endpoint, no change to who may sign in, no new cross-process counter (see Accepted trade-offs).

## Plan

*   Add `recall` to `FREE_ACCOUNT_TOOLS` with `FREE_DAILY_RECALLS = 3`. Recalls are counted in the same per-day usage file as captures, keyed per credential (the same `usageId` captures use). The count is reserved before the tool runs, synchronously, so overlapping calls in one process cannot exceed 3.
*   A reserved recall is given back only when the call throws or the result has `isError`. A recall that runs and returns nothing found counts (it did the work); this is the rule stated to users.
*   For free callers, `recall` arguments are bounded: `limit` at most 5, `query` at most 500 characters (extra is cut). `repoPath` is already refused for account callers.
*   In `buildRecallResponse`, when the call runs inside an account (tenant) scope, skip the local-tier upsell tail. The server has already decided whether this caller may recall, so the local `checkLimit('recall')` must not add an "Upgrade" text or a checkout link for hosted callers. Local (non-tenant) behavior is unchanged.
*   Connector refusal messages carry no link: "recall is not on your plan." and "Free plan: 3 recalls a day, used up for today (resets at midnight UTC)." The capture refusal gets the same link-free treatment. `thumbgate connect` (CLI output) keeps its `/pricing` link, because the CLI is not inside a plugin.
*   The OAuth consent page text and the free-key response body state the new allowance (3 recalls a day) so they match the server.
*   Public text: `public/pricing.html` and `public/llm-context.md` call recall a Pro feature in the context of the local CLI tier, which stays true. Each gets one added sentence: in the hosted Claude and ChatGPT connector a free account gets 3 recalls a day. `docs/connectors.html` lists the connector's free tools and limits and is corrected to include recall.

## Alternatives

*   Let free accounts call `search_lessons` too: rejected; larger give-away and not needed for a first lookup.
*   Raise `feedback_summary`'s window for free: rejected; it is not a lookup by topic.
*   Keep recall Pro-only and rely on the summary: rejected; a free plugin user could only read back the last items, and OpenAI forbids selling the upgrade inside the plugin.
*   Unlimited free recall: rejected; no cap on reads, and nothing left for Pro in chat.
*   Free recall with no provenance writes: rejected for now; it needs a read-only mode in the context builder that Pro recall does not have, and the writes are small, capped by 3 calls a day and the 500-character query bound, and stay in the caller's store.
*   A number other than 3: 3 keeps it the same order of size as the 2 daily saves (enough to look up what you saved, not a search product). Easy to change later; it is one constant.

## Files

*   `scripts/free-account-key.js`
*   `src/api/server.js`
*   `adapters/mcp/server-stdio.js`
*   `tests/free-account-key.test.js`
*   `public/pricing.html`
*   `public/llm-context.md`
*   `docs/connectors.html`
*   `.changeset/free-connector-recall.md`

## Critical User Journeys (CUJs)

1. Given a free account that saved the lesson "reply too formal for customers", when it asks recall for "formal replies" three times in a UTC day, then each returns the saved lesson and no link, and the fourth says the daily recall limit is used up and resets at midnight UTC (no link).
2. Given two free accounts A and B, when B saves a lesson and A runs recall on the same words, then A's result contains none of B's lessons.
3. Given a Pro account, when it runs recall five times, then none is refused and no free-usage row is written for it.
4. Given a free account, when it calls `search_lessons`, `retrieve_lessons` or `prevention_rules`, then it is refused as before.

## Detailed Implementation Plan

1. `scripts/free-account-key.js`: add `recall` to `FREE_ACCOUNT_TOOLS`; add `FREE_DAILY_RECALLS = 3`; usage entries become `{ day, captures, recalls }`, read with `|| 0` so older files without `recalls` stay valid and day rollover starts both at 0. `checkFreeAllowance` counts `recall` like `capture_feedback` when `count: true`, and refuses with a link-free message. `releaseFreeCapture` takes an optional `tool` (default `'capture_feedback'`) and decrements the matching counter, never below 0. The not-allowed message for other tools becomes "<tool> is not on your plan." The `issueFreeKey` limits body gains `recallsPerDay: 3`. `UPGRADE_NOTE` remains only in `connectCommand` output.
2. `src/api/server.js` (tools/call, free branch): when the tool is `recall`, bound `limit` and `query` as above before running; reserve as for captures; `freeCaptureReservation` also stores the tool name; the catch block and the post-call `isError` check both call `releaseFreeCapture` with that tool name. `tools/list` already filters by `FREE_ACCOUNT_TOOLS`. Update the consent lines ("Save your thumbs up and thumbs down (2 a day on Free)" and the read line) to mention 3 recalls a day.
3. `adapters/mcp/server-stdio.js`: in `buildRecallResponse`, append the upsell tail only when there is no tenant data scope (`tenantDataScope()` is null).
4. `tests/free-account-key.test.js`: (a) a free key lists and may call recall; the 4th call is refused, and neither the refusal nor any recall result text contains `http`; (b) a recall that throws and one that returns `isError` each leave the capture count and the recall count unchanged, checked in the usage file; (c) recall of account A never returns a lesson saved by account B, for key callers and SSO callers, including repeating A's query after B's (cache); (d) a Pro key runs recall 5 times and no usage row is written for it; (e) a free key is still refused for `search_lessons`, `retrieve_lessons`, `prevention_rules`; (f) a usage file without `recalls` is read as 0 and a new day resets it; (g) 10 parallel free recalls in one process give exactly 3 successes; (h) `limit` above 5 and a query above 500 characters are bounded; (i) `feedback_summary` on a free account returns the lessons it just saved (documents the "before" state).
5. Public text: one sentence in each of `public/pricing.html` (next to the Free vs Pro comparison) and `public/llm-context.md` (next to the Pro line); correct `docs/connectors.html`. Run `tests/skill-pricing-claims.test.js` and `tests/funnel-invariants.test.js`; they assert the local tier's recall limit of 0, which must still pass.
6. Run the touched tests plus `tests/mcp-oauth-sso.test.js`, `tests/rate-limiter.test.js`, `tests/api-server.test.js` and `tests/cli-trial-and-help.test.js`.

## Risks and mitigations

*   One person with several free credentials (a connect key plus SSO emails) gets 3 recalls per credential. Each credential's store holds only its own data, so the worst case is more reads of data that person already owns. The per-credential limit is stated as per credential, not per person. Key minting is limited per network (5 an hour, in memory).
*   The usage file is read and rewritten by one process synchronously, as captures are today. With several server replicas the counter could be off by a call; same limitation as captures, accepted.
*   Public claims drift: step 5 and the two claim tests.
*   Usage file shape: missing `recalls` is read as 0.

## Accepted trade-offs

*   Chat-side recall stops being a Pro differentiator. Pro keeps unlimited saves, search and retrieve tools, rules, exports and local enforcement.
*   Free recall appends small provenance and cache entries in the caller's own store (bounded by 3 calls a day and the query cap) instead of being write-free.
*   The counter is not cross-process safe (as for captures).
*   An empty recall result still counts toward the 3.
