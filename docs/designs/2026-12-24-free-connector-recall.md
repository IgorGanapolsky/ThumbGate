# Free recall on the hosted connector

*   **Author:** Claude (ThumbGate project, ChatGPT plugin thread). Requested by Igor Ganapolsky (owner); coordinator decision 2026-12-24.
*   **Status:** In Review
*   **Date:** 2026-12-24

## Overview

ThumbGate's hosted connector (`https://thumbgate.ai/mcp`, added by users to Claude and soon ChatGPT) gives each signed-in account its own private lesson store. Free accounts today can save lessons and read counts, but cannot ask for them back by topic. This design lets a free account run the `recall` tool 3 times per UTC day against its own store.

Terms used below:
*   **Free account / free caller**: a connector caller whose plan is free: a key made by `thumbgate connect` (plan `free`), or a signed-in email with no paid key (`resolveConnectorCaller` in `src/api/server.js` returns `free: true`).
*   **Pro, operator, reviewer callers**: a paid key or an email linked to one; a server-level operator or admin key; the reviewer key. None of them pass through the free branch.
*   **Key caller / SSO caller**: a key caller signs in by pasting a key (usage is counted per key); an SSO caller signs in with Google or Apple (usage is counted per hashed email). Both are "credentials" below, and the daily count is per credential, not per person. The usage counter is `usageId` in `src/api/server.js`.
*   **Own store (tenant store)**: the per-account data directory the server selects for every account call (`withDataScope({ kind: 'tenant', ... })`). All reads and writes of an account call happen inside it.
*   **Recall**: the MCP tool `recall` (`buildRecallResponse` in `adapters/mcp/server-stdio.js`). It takes `query`, `limit` and `repoPath`, builds a context pack from the caller's own saved lessons and related items, and returns up to `limit` (default 5) titled items as text. It is a keyword and score lookup by topic. `search_lessons` and `retrieve_lessons` are different tools with richer search; they stay Pro-only.

## Problem

On the connector a free account may call only `capture_feedback`, `feedback_stats` and `feedback_summary`, with 2 captures a day (`scripts/free-account-key.js`: `FREE_ACCOUNT_TOOLS`, `FREE_DAILY_CAPTURES`). `recall` is refused with a Pro message and a `/pricing` link. A new free user can save lessons and see a summary of the most recent ones (`feedback_summary` returns recent entries, 20 by default), but cannot look anything up by topic, so the first experience is a note jar.

OpenAI's plugin guidelines (https://developers.openai.com/plugins/app-guidelines.md, section 5.1, stored copy read 2026-12-19) say a plugin must not promote upgrades or link directly to a checkout or other transactional page, and may explain that a feature is not on the user's plan and link to an informational page about plans. `/pricing` has checkout buttons. So the free path has to be useful on its own, and no connector text may link to `/pricing`.

Two more facts found in review of the code:
*   Today, a free caller's `recall` that passed the server check would still carry a checkout link: `buildRecallResponse` calls `checkLimit('recall')`, which refuses free-tier contexts (limit 0), and then appends "Pro pack: https://thumbgate.ai/checkout/pro" to the result text.
*   `recall` is not a pure read. Inside the caller's own store (`scripts/contextfs.js`) it creates the namespace folders on first use, appends the built context pack (up to about 6,000 characters) to `packs.jsonl`, appends to the provenance `events.jsonl`, and appends to the semantic cache. Outside it, like every connector tool call, it adds a line to the server's tool-call log (`recordToolCall`, existing behavior for all callers). No lesson, rule or other account's data is changed. `scripts/tool-registry.js` advertises `recall` as `readOnlyHint: true`; that stays (see Plan).

## Goals

*   A free connector caller can run `recall` 3 times per UTC day and gets a clear refusal on the 4th.
*   Recall for a free account reads only that account's own store. It never changes lessons or rules and never touches another account's data. Its writes are limited to the list above (the caller's own store, the usage counter and the existing server tool-call log), and a test checks that, apart from the usage file and the tool-call log, every file a free recall creates or changes is under the caller's own store directory. The reviewer key, which may call only read-only tools, keeps recall exactly as today.
*   Nothing a free caller receives from the connector (refusals and recall results) contains a link to a page with checkout buttons.
*   Pro, operator and reviewer callers behave as they do today.
*   The connector docs page states the free plan as the server enforces it; the local-tier pages are unchanged and stay true.

## Non-Goals

*   No price or Pro limit change. No change to the local CLI free tier (`scripts/rate-limiter.js` keeps `recall: 0` for local installs and the CLI paywall text).
*   No change to `search_lessons`, `retrieve_lessons`, `prevention_rules`.
*   No new endpoint, no change to who may sign in, no new cross-process counter (see Accepted trade-offs).

## Plan

*   Add `recall` to `FREE_ACCOUNT_TOOLS` with `FREE_DAILY_RECALLS = 3`. Recalls are counted in the same per-day usage file as captures, keyed per credential (the same `usageId` captures use). The count is reserved before the tool runs, synchronously, so overlapping calls in one process cannot exceed 3.
*   A reserved recall is given back only when the call throws or the result has `isError`. A recall that runs and returns nothing found counts (it did the work). This is stated in the tool description for free callers ("a lookup that finds nothing still counts"). The refund goes to the day the reservation was made (stored with the reservation), so a call that finishes after midnight UTC never reduces the next day's count.
*   For free callers, `recall` arguments are rebuilt from an allowlist of two fields: `query` (text, cut at 500 characters, silently) and `limit` (an integer clamped to 1-5; anything else becomes 5). Every other key is dropped. `repoPath` is already refused for account callers.
*   For a free caller the `tools/list` handler replaces the `recall` description with a fixed string (`FREE_RECALL_DESCRIPTION`, in `src/api/server.js`): "Look up lessons you saved by topic. Free accounts get 3 recalls a day, and a lookup that finds nothing still counts, so call it only when the user asks to look something up. Each lookup keeps a small private cache in your own store." (no link). `hostedToolSpec` is not caller-aware, so the override is applied in the `tools/list` handler after the free filter: `listCaller.free ? tools.map(...) : tools`. The input schema is left as is (`repoPath` is refused for account callers).
*   The `recall` annotation stays `readOnlyHint: true` (scope `mcp:read`, risk tier read-only). Changing it would break `tests/mcp-tool-annotations.test.js`, would change the OAuth scope the tool needs and would make the reviewer key (which may call only read-only tools) lose it. Instead, the free caller's description says plainly that a lookup keeps a small private cache in the account's own store. This is accepted as the same kind of internal log every read-only tool already leaves in the tool-call log; see Accepted trade-offs.
*   In `buildRecallResponse`, when the call runs inside an account (tenant) scope, skip the local-tier upsell tail. The local `checkLimit('recall')` does not block the call (the pack is built either way; it only decides whether the tail is appended), so for hosted callers it only needs its tail removed. Access is decided earlier by the server's free branch, which classifies callers with `isFreePlan`. The hosted connector never shows an upgrade pitch to any account, so the tail is dropped for every account call, including a key with an unusual plan that the free branch does not classify as free (such a key can already recall without a daily cap today; that existing gap is out of scope here and recorded under Risks). Local (non-tenant) behavior is unchanged.
*   Connector refusal messages carry no link: "recall is not on your plan." and "Free plan: 3 recalls a day, used up for today (resets at midnight UTC)." The capture refusal gets the same link-free treatment. `thumbgate connect` (CLI output) keeps its `/pricing` link, because the CLI is not inside a plugin.
*   The OAuth consent page text and the free-key response body state the new allowance (3 recalls a day) so they match the server.
*   Public text: only `public/docs/connectors.html` (served at `/docs/connectors`) changes. It has no free-plan text today, so it gets a short new section: the three free tools plus recall, 2 saves and 3 recalls a day, resetting at midnight UTC, no link to checkout. The other surfaces that call recall a Pro feature describe the local CLI tier, which does not change, so they stay true and are not edited: `public/pricing.html` and `public/llm-context.md` (both contain generated `product-facts` blocks, so a hand edit there would be overwritten or fail the facts check), `public/pro.html`, `public/guide.html`, `public/guides/thumbgate-questions-answered.html`, `public/learn/what-is-thumbgate.html`, `docs/README-DETAILS.md`, `.well-known/llms.txt`, `CHANGELOG.md`, `skills/thumbgate/SKILL.md`. These pages therefore understate what a free connector account gets; making the generated pricing facts mention the connector's free recall is a follow-up change to `config/product-facts.json` and `scripts/product-facts.js`, deliberately not part of this one. `docs/designs/2026-12-22-free-hosted-key.md` says refusals carry the pricing link; this design supersedes that, and a line saying so is added to it.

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
*   `docs/designs/2026-12-22-free-hosted-key.md` (one added line marking its pricing-link sentence as superseded)
*   `public/docs/connectors.html`
*   `tests/mcp-oauth-sso.test.js`
*   `.changeset/free-connector-recall.md`

## Critical User Journeys (CUJs)

1. Given a free account that saved the lesson "reply too formal for customers", when it asks recall for "formal replies" three times in a UTC day, then each returns the saved lesson and no link, and the fourth says the daily recall limit is used up and resets at midnight UTC (no link).
2. Given two free accounts A and B, when B saves a lesson and A runs recall on the same words, then A's result contains none of B's lessons.
3. Given a Pro account, when it runs recall five times, then none is refused and no free-usage row is written for it.
4. Given a free account, when it calls `search_lessons`, `retrieve_lessons` or `prevention_rules`, then it is refused with the new link-free "not on your plan" message.

## Detailed Implementation Plan

Phases, each leaving the build and its tests passing:

**Phase 1: usage module (`scripts/free-account-key.js`).**
*   Add `recall` to `FREE_ACCOUNT_TOOLS`; add `FREE_DAILY_RECALLS = 3`.
*   Usage entries become `{ day, captures, recalls }`; every read uses `|| 0` so older files without `recalls` stay valid, and a day rollover starts both at 0.
*   A per-tool counter map: `capture_feedback` uses the entry field `captures` (limit 2), `recall` uses `recalls` (limit 3). `feedback_stats` and `feedback_summary` return `{ allowed: true }` with no `day` and count nothing. The first-write rollover loop (delete entries whose `day` is not today) is unchanged and keeps entries that hold both counters.
*   `checkFreeAllowance({ key, toolName, feedbackDir, count, now })` counts `recall` exactly as it counts `capture_feedback` when `count: true`, and returns `{ allowed: true, day }` (the UTC date string used for the count) or `{ allowed: false, message }`. Messages carry no link: "<tool> is not on your plan." for other tools; "Free plan: 2 thumbs a day, used up for today. It resets at midnight UTC." for captures; "Free plan: 3 recalls a day, used up for today. It resets at midnight UTC." for recall.
*   `releaseFreeCapture({ key, feedbackDir, tool = 'capture_feedback', day })` decrements that tool's counter on `day` (default today), never below 0. Its old optional `now` parameter is removed; the only caller is `src/api/server.js` and no test passes `now` to it.
*   `issueFreeKey` limits body gains `recallsPerDay: 3` next to `capturesPerDay`. `UPGRADE_NOTE` stays only in `connectCommand` output.

**Phase 2: server branch (`src/api/server.js`).**
*   `tools/list`: after the free filter, when `listCaller.free`, replace the `recall` entry's description with `FREE_RECALL_DESCRIPTION` (text in Plan).
*   `tools/call`, free branch, in this order: (1) the existing blocked-argument check (`repoPath` and other path arguments are refused with the existing error, before anything is rebuilt or counted); (2) for `recall`, rebuild the arguments from the allowlist: `query` is the string value cut at 500 characters (a missing or non-string value becomes the empty string), `limit` is `Number(value)` when it is an integer from 1 to 5, otherwise 5 (so 0, negative, fractional, NaN, text and 7 all become 5); every other key is dropped; the rebuild happens inside `if (accountIdentity && freeAccount)`, after the blocked-argument check and before `checkFreeAllowance`; `args` is declared with `let` (it is `const` today and `runTool` closes over it) so `runTool` sees the rebuilt value; `capture_feedback`, `feedback_stats` and `feedback_summary` keep their original arguments; (3) `checkFreeAllowance` with `count: true`; (4) when allowed and the tool is `capture_feedback` or `recall`, set `freeCaptureReservation = { feedbackDir, tool: name, day: allowance.day }` (not for `feedback_stats` or `feedback_summary`, which count nothing).
*   Refund: in the catch block and after the call, `releaseFreeCapture({ key: usageId, feedbackDir, tool: reservation.tool, day: reservation.day })`. After the call: capture refunds when `result.isError` or `structuredContent.accepted === false` (as today); recall refunds only when `result.isError`. A recall that finds nothing is not refunded.
*   Consent page strings (`renderConnectConsent`, near line 8051): free accounts see "Save your thumbs up and thumbs down (2 a day on Free)" and "Read your feedback counts and summary, and look up saved lessons (3 a day on Free)". Paid text is unchanged.

**Phase 3: recall tail (`adapters/mcp/server-stdio.js`).** In `buildRecallResponse`, append the upsell tail only when `tenantDataScope()` is null.

**Phase 4: public text.**
*   `public/docs/connectors.html`: after the "Reviewer Credential Policy" section add `<h2>Free plan</h2>` followed by a `<ul>`: the free tools (`capture_feedback`, `feedback_stats`, `feedback_summary`, `recall`), "2 saves and 3 recalls a day, resetting at midnight UTC", and "Other tools are available on paid plans." No link to checkout.
*   One added line at the top of `docs/designs/2026-12-22-free-hosted-key.md`: "Superseded in part by 2026-12-24-free-connector-recall.md: connector refusals no longer carry a pricing link."
*   `.changeset/free-connector-recall.md`: front matter `"thumbgate": patch`, then: "Free accounts on the hosted connector can run `recall` 3 times a day; connector refusal messages no longer link to the pricing page."
*   No other surface changes (list in Plan).

**Phase 5: tests.** Existing assertions to change: `tests/free-account-key.test.js` line 132 (the third thumb's refusal now matches /used up for today/ and has no `thumbgate.ai/pricing`) and lines 150-152 (free `recall` is no longer refused; it asserts a result, and that `search_lessons` is refused with "is not on your plan"); `tests/mcp-oauth-sso.test.js` line 442 (a free SSO account's `recall` is no longer "needs Pro"; it asserts a result, and a `search_lessons` call is refused with "is not on your plan"); lines 222 and 433 still pass and are re-run. New tests, in `tests/free-account-key.test.js` unless noted:
*   (a) a free key lists `recall` and may call it; the 4th call is refused with the link-free message.
*   (b) a recall that throws and one that returns `isError` each leave both counters unchanged, read from the usage file. The server loads `callTool` from `adapters/mcp/server-stdio` inside the handler, so the test replaces it with `mock.method(require('../adapters/mcp/server-stdio'), 'callTool', ...)` to throw, to return `{ isError: true }`, or to record the arguments it was given (this stub is also how (h) observes the rebuilt arguments).
*   (c) recall of account A never returns a lesson saved by account B, for key callers (here, using `keyA` and `keyB`-style free keys) and SSO callers (in `tests/mcp-oauth-sso.test.js`, extending the test that already uses two accounts with `connect(email)` and `call(token, ...)`), including repeating A's query after B's.
*   (d) a Pro key runs recall 5 times and no usage row is written for it.
*   (e) a free key is still refused for `search_lessons`, `retrieve_lessons`, `prevention_rules`.
*   (f) a usage file without `recalls` reads as 0; a new day resets it (the clock is passed as `now`).
*   (g) 10 parallel free recalls in one process give exactly 3 successes.
*   (h) `limit` values 0, -1, 2.5, "x", 7 become 5 and a 600-character query is cut at 500.
*   (i) a refund after the date changed reduces the reservation day's count only; and the files a free recall creates or changes, found by listing the legacy store directory and the tenant directory (from `partitionFeedbackPaths`) before and after, are all under the tenant directory except `free-account-usage.json` and the tool-call log.
*   (j) no ThumbGate-authored text a free caller receives contains `http`: refusal messages, the `tools/list` descriptions, the consent lines (the strings in the `can` list, not the whole HTML page, which has form targets) and the free-key response body; and a recall result for a saved lesson that contains no URL. Results of `feedback_stats` and `feedback_summary` are not asserted (they echo user data and may contain existing dashboard text).
*   (k) the free caller's `tools/list` shows `FREE_RECALL_DESCRIPTION` for `recall`; a Pro caller's shows the registry description; `recall` is still `readOnlyHint: true`.
*   (l) `buildRecallResponse` inside `withDataScope({ kind: 'tenant', ..., authContext: { tier: 'free' } })` has no "Pro pack" and no `http`; outside a scope it still has the tail, with `rate-limiter.checkLimit` forced to `{ allowed: false }` by `mock.method` so a trial or licensed test environment cannot make the test flaky.
*   (m) `feedback_summary` on a free account returns the lessons it just saved (a regression test of today's behavior, kept because the design relies on it as the free user's "before").

**Phase 6: run.** The touched tests, plus `node scripts/product-facts.js --check` (nothing it manages is edited, so it must stay clean), `tests/mcp-tool-annotations.test.js`, `tests/tool-registry.test.js`, `tests/mcp-oauth-reviewer.test.js`, `tests/mcp-oauth-sso.test.js`, `tests/rate-limiter.test.js`, `tests/skill-pricing-claims.test.js`, `tests/funnel-invariants.test.js`, `tests/cli-trial-and-help.test.js`, `tests/api-server.test.js`.

## Risks and mitigations

*   A caller whose key plan is neither free nor paid is not counted by the free branch (existing gap), so it can recall without a daily cap; the design does not change that and the tail removal does not hide anything a customer pays for. Follow-up, not in this change.
*   Storage: each uncached recall appends up to about 6,000 characters to two files (`packs.jsonl`, the semantic cache) with no retention cleanup; at 3 a day this is roughly 13 MB per account per year, accepted. Reads scan those files per call; at this size that is milliseconds.
*   One person with several free credentials (a connect key plus SSO emails) gets 3 recalls per credential. Each credential's store holds only its own data, so the worst case is more reads of data that person already owns. The per-credential limit is stated as per credential, not per person. Key minting is limited per network (5 an hour, in memory).
*   The usage file is read and rewritten by one process synchronously, as captures are today. With several server replicas the counter could be off by a call; same limitation as captures, accepted.
*   Public claims drift: the reviewed-and-unchanged list in Plan, and `tests/skill-pricing-claims.test.js` and `tests/funnel-invariants.test.js`, which still assert the local tier's recall limit of 0.
*   Usage file shape: missing `recalls` is read as 0.

## Accepted trade-offs

*   Chat-side recall stops being a Pro differentiator. Pro keeps unlimited saves, search and retrieve tools, rules, exports and local enforcement.
*   Free recall appends small provenance and cache entries in the caller's own store (bounded by 3 calls a day and the query cap) instead of being write-free.
*   The counter is not cross-process safe (as for captures).
*   An empty recall result still counts toward the 3.
*   `recall` stays advertised as read-only although it leaves small private cache and provenance entries in the caller's own store (the same kind of internal log every read-only tool leaves in the tool-call log). The free description discloses it. Changing the annotation would alter OAuth scopes and the reviewer key's access, which is out of scope.

<!-- design-review
verdict: GO
doc_sha256: 65b89c5c6ba1d0d08ed01a4d5fa01c30171a548960c45c6cabb3951e19977a3e
author_run: cse_01XTbxEYNUBqsmkN4EP3iCvH
stamped_at: 2026-12-24T18:08:14Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-24-free-connector-recall/comprehension.md
report_sha256 comprehension: 95037a755ce96ef97dfae514ed8eb7c3fbd431e8740406a980d172e654dc26a0
review adversarial: docs/designs/reviews/2026-12-24-free-connector-recall/adversarial.md
report_sha256 adversarial: 352980f64f2f14f403391dca10901f83c79ff4181170876779a382e7f4bd080c
review readiness: docs/designs/reviews/2026-12-24-free-connector-recall/readiness.md
report_sha256 readiness: 654a7aa79af803e25c3d619ea36f7abfe653ab03d5d596c5d4e301de88b8551d
-->
