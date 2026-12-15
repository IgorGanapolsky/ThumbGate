# Measure consented visits and confirmed payments

## Problem

Public pages load tracking helpers, but nothing initializes PostHog. The existing proxy forwards browser headers, converts binary data to text and omits SDK paths. A completed Stripe Checkout session can start a free trial. Counting success-page visits, pending payments or free trials as payments misstates demand.

## Goals

One pageview per consented page load and one install or checkout signal per intended action. One best-effort stripe_paid emission per newly recorded external, live, positive, paid Checkout session. Keep analytics errors invisible to the payment path. Keep anonymous browser and payment counts separate. Never infer a linked purchase conversion or profit.

## Plan

1. The existing server replaces __POSTHOG_API_KEY__ from POSTHOG_API_KEY only when THUMBGATE_POSTHOG_ENABLED is exactly 1. Unset, 0, or other values disable browser configuration and server payment capture. The /ingest proxy also refuses requests with HTTP 503 before any upstream I/O when disabled or the key is invalid. Configuration changes apply after process restart; already in-flight requests cannot be recalled. Accept only safe public project tokens matching phc_ followed by at least 16 alphanumeric, dash or underscore characters, never a personal key. Fail closed on invalid input. Use an inline initializer on the six pages with tg-analytics.js and add it at render time for other pages with site-funnel.js. Exclude private paths including sign-in, receipt, checkout, owner, strict CSP, errors, GPC and DNT. Omit configuration for those responses. Keep existing CSP. Serve static assets and array config from the fixed US assets host, event and flags paths from the fixed US ingestion host. Preserve binary bodies, strip client credentials, cookies, IP, origin and referrer headers, and never forward upstream cookies or redirects.
2. Use the existing banner and its stored granted choice, including live accept, withdrawal and cross-tab changes. Start once after consent. Store a scope marker alongside the existing preference. Require both a public banner grant explicitly naming PostHog (desktop and mobile) and the shared granted value. Re-prompt legacy and GA-only grants on eligible public pages. Clear scope on denial, never grant it from checkout. Recheck both on storage changes. Disable automatic capture, replay, surveys, profiles for anonymous people, automatic page and leave events and feature flag requests. Use the SDK queue and explicitly capture $pageview. Gate every send, including buffered events, on current consent and privacy signals. Drop user input, URL parameters, fragments, referrers, dynamic paths, raw UTM values, email, customer data and unknown properties using an allowlist. Permit only fixed routes, categorical event properties, anonymous technical identifiers and the public token. Never loosen privacy or interfere with existing GA, Plausible or first-party delivery. Use a single owner per PostHog event. Route hero and navigation install clicks through tgTrack, retain existing first-party signals and handle the separate Team form.
3. In scripts/billing.js, reuse the signature-verified handler for checkout.session.completed and checkout.session.async_payment_succeeded. After the durable revenue claim and successful ledger append, only for isNewRevenueRecord, require payment_status paid, live mode, positive integer amount_total, an external buyer classification and a real session ID. Ignore test, internal, unknown, unsigned, pending, trial, replay and failed writes. The webhook response and fulfillment remain unchanged. Guard every analytics operation, including serialization, synchronous errors and asynchronous rejection. No await or retry in the webhook. Send one short-timeout JSON POST to https://us.i.posthog.com/capture/ without redirects. The session ID can unlock receipt details. Never export it or buyer identifiers. Derive distinct_id by SHA-256 with a ThumbGate session domain prefix and a separate deterministic event-specific UUIDv5 from the session ID, because PostHog drops raw non-UUID IDs. Classify in memory using the original session, normalized customerEmail from customer_details.email or customer_email, live flag and original metadata. Test owners, external buyers and absence of the raw session ID throughout the request. Include plan and source from known categories, amount in Stripe minor units and currency. Set is_test to false for these admitted live paid events. Unknown labels become other. Disable person profiles and GeoIP enrichment.
4. Test offline with synthetic signed events and mocked transport. Assert duplicate suppression, no effect on HTTP response on a failed or stalled request, exclusion of unconfirmed events, missing config and refusal of private values. Run consent and propagation tests, script loading and proxy tests, existing regressions, local suite and packaging checks. No production event or checkout for testing. Keep CI off per the request. Inspect only genuine post-deploy activity before claiming collection. The first-party ledger stays authoritative. There is no historical backfill or delivery guarantee.

## Event boundaries

Apply clarity.isPrivatePath and isSiteFunnelSkippedPath plus explicit receipt and sign-in exclusions. Only instrument public HTML with an eligible helper and public consent tag. Unknown routes get a fixed other label. Restrict the proxy to SDK GET, HEAD and POST routes with safe SDK query fields, 1 MiB binary request limit, five-second upstream deadline and cancellation on disconnect. Test oversized bodies and stalled upstreams.

The delegated site-funnel click listener routes hero copy and nav install to tgTrack for install_click while keeping legacy install_copy and cta_click first-party events. Other helper events keep their names. Pro checkout links emit click_pro_cta via track. The separate Team form emits click_pro_cta via tgTrack on valid submit. Both count intent. Only the consented initializer owns $pageview. An unpaid completion returns payment_pending before the revenue claim. A later paid async success may therefore claim the session once. Test this sequence and replay.

## Explicit consent and dispatch definitions

The shared localStorage key is thumbgate_analytics_consent and the scope key is thumbgate_posthog_consent; both must equal granted. The public HTML marker is <script data-tg-posthog>. scripts/clarity.js detects that marker and invokes buildConsentTag with posthog:true. Only that disclosed public banner acceptance may set the PostHog scope to granted. A denial clears it from any banner. Checkout and GA-only acceptance cannot grant it.

For hero_install_copy_primary and hero_install_copy, site-funnel.js owns the DOM action: track(install_copy, props) invokes tgTrack(install_click, props, true) for PostHog only and retains the original install_copy for GA, Plausible and first-party telemetry. For nav_install_free the same mapping retains original cta_click outside PostHog. Legacy names remain eligible for other triggers but must not be sent to PostHog for these three mapped actions. The third tgTrack argument is the boolean true, not an options object. The Team form owns its valid-submit click_pro_cta via tgTrack with that same PostHog-only argument. The initializer alone owns pageview.

After withdrawal, future captures resume only following a new explicit grant; initialization is not repeated during the page load. Events discarded from the pending SDK stub are not replayed. Re-grant never adds a second pageview; if the original pageview was discarded during withdrawal before SDK load it remains absent. Counts are best effort, with at most one pageview per load.

## Verification and limits

Cover hero_install_copy_primary, hero_install_copy and nav_install_free. Filter both before capture and at the SDK before_send hook. Use immediate sendBeacon without SDK batching, disable automatic SDK features and clear the pending stub queue on withdrawal. Inspect real SDK traffic with offline synthetic inputs, including withdrawal before load and no later retry. In-flight requests cannot be recalled. Limit analytics to 32 concurrent requests per process, including upload, return 429 on overload and cancel slow uploads after five seconds. Check that saturation leaves the billing route available.

## Wire contract

Default deny at each boundary. The fixed HTTPS us-assets.i.posthog.com host serves GET/HEAD /static/array.js and /array/phc_<alphanumeric, dash or underscore>/config.js. POST only to us.i.posthog.com at /e, /i/v0/e, /capture, /batch, /decide, /engage and /flags, with optional trailing slash. Only forward ip and beacon as 0 or 1, numeric _ and ver with digits and dots, and compression as gzip-js, gzip, base64 or lz64. Only forward content type and encoding plus fixed Host. Discard remaining query and request headers. Return only content type, cache control and content encoding from the upstream.

Public events are $pageview, install_click, install_copy, cta_click, click_pro_cta, checkout_direct_post, view_pricing, pricing_view, matrix_view and ai_agent_click. Browser property page is /, /pricing, /install, /host-matrix, /grok, /udemy or other. Permit cta_id from the three named install IDs plus pricing_team_seats_checkout, pricing_pro_checkout, pricing_pro_annual_checkout, hero_pro_link, nav_pro_checkout, plan_id pro or team, route plugin or script, billing_cycle annual or monthly. Use the third tgTrack argument for PostHog-only dispatch for install and Team, checking unchanged GA/Plausible counts with both helpers. Use in-memory persistence. Rebuild final properties with these fields, configured token, random SDK UUID distinct_id, fixed is_test:false, no profile processing or GeoIP. The flag labels eligible observations, not authenticated people. Client-supplied properties cannot change it. Deployment diagnostics remain is_test:true in the separate hosted CLI adapter. Allow only SDK UUID and timestamp as envelope metadata. Example after redaction:
    {"event":"install_click","properties":{"page":"/","cta_id":"nav_install_free","token":"<project>","distinct_id":"<random uuid>","is_test":false,"$process_person_profile":false,"$geoip_disable":true}}

Server source is website, pricing, homepage, install, cli, github, google, chatgpt, direct or other. Plan is pro, team, pro_annual, diagnostic, sprint or other. Currency is lowercase three-letter ISO code, amount a positive safe integer. No arbitrary metadata. Example after redaction:
    {"api_key":"<project>","event":"stripe_paid","uuid":"<uuidv5>","properties":{"distinct_id":"<hash>","amount":1900,"currency":"usd","plan":"pro","source":"pricing","is_test":false,"$process_person_profile":false,"$geoip_disable":true}}

For offline verification use the captured https://www.thumbgate.ai/ingest/static/array.js (SHA-256 45017ac99d76458100d5b3fa32d2bd5e9d3c8d3d8bff182f6b0ec819ebbda2d3). If changed, record its new digest and repeat the checks. In local Chromium intercept all requests, fulfill only local HTML, helper scripts and that SDK from disk, stub sendBeacon, decode JSON or compressed bodies and reject all real network calls. Simulate withdrawal before release of the SDK script, then a failed transport and denial. Assert no delayed events after ten seconds. Use a synthetic project value and private URL canaries. No live writes.

## Fixed payment mapping and checkpoints

Narrow the payment contract to exactly one representation. Use the lower-case hex SHA-256 of UTF-8 thumbgate:checkout: followed immediately by the session ID. The event uses RFC 4122 UUIDv5 in the standard URL namespace 6ba7b811-9dad-11d1-80b4-00c04fd430c8 over UTF-8 https://thumbgate.ai/stripe_paid/ followed immediately by that same ID. Fixture cs_live_confirmed yields 0404ae5796bef5cb39e832ab87b8d71e7ff5f1374b26e067b1f6107b8e6db93f and cd958a26-8c61-5a38-82e2-12a456bc7311. Assert these outputs and absence of raw ID and buyer information in the entire request.

Choose metadata.planId then plan then packId. Map annual Pro (plan pro plus billingCycle annual, annual or pro_annual) to pro_annual. Monthly Pro stays pro. Source follows existing extractAttribution (utmSource, source, then checkout-reference fallback). Apply categorical limits after mapping.

Build and test the signed webhook (including monthly and annual mappings), then public consent and event tests, then proxy tests (reverse the custom header expectation in tests/api-server.test.js) before the local suite. PR #6327 is a separate hosted CLI adapter. Its web-event paths must be removed and its persisted legacy web rows rejected before both PRs are enabled, because first-party browser consent is not PostHog consent. It retains CLI observations and startup diagnostics only. No dashboard change or historical data import is in scope.

## Accepted trade-offs

The public ingestion token allows fabricated events. Treat all PostHog counts as unauthenticated indicators. Resolve any discrepancies against Stripe reconciliation and the ledger. No analytics signal authorizes fulfillment, and no real payment or third-party data is needed for tests.

## Alternatives

A browser success event misses closed tabs and can be forged. The server can distinguish a collected payment from a trial. A durable analytics outbox would increase writes and retention. The existing per-session ledger boundary plus best-effort delivery keeps analytics off the critical path. Aggregate revenue is reconciled independently.

## Files

- scripts/billing.js handles the paid event.
- src/api/server.js and scripts/hosted-config.js handle rendering, public-key validation and proxy routing.
- scripts/clarity.js connects the consent manager.
- public/tg-analytics.js and public/js/site-funnel.js implement consented browser events.
- public/index.html, public/pricing.html, public/install.html, public/grok.html, public/host-matrix.html and public/udemy.html carry the initializer.
- tests/no-orphan-posthog.test.js, tests/site-funnel.test.js, tests/api-server.test.js and tests/stripe-webhook-route.test.js cover the behavior.

## Rollout and recovery

Keep this PR focused on consented public browser events and verified payment notifications, coordinated with the separate hosted CLI PR #6327. Each PR stays below the repository review-size threshold. Run compatibility checks with both changes locally before enablement. No release, billing configuration or branch-protection changes. After normal review, inspect the served script and PostHog project for actual traffic. A missing or invalid key, or THUMBGATE_POSTHOG_ENABLED not equal to 1, disables both senders and the proxy. Test all three enable states against rendered pages, payment captures and proxy upstream call counts. Test is_test:false at the final browser before_send output and the serialized Stripe wire request, with startup diagnostics remaining is_test:true. Roll back the PR through normal review on regressions. Browser consent is separate from the minimal server-side transaction notification. Observe event totals separately from the financial ledger.

<!-- design-review
verdict: GO
doc_sha256: 80c8ee363bf9471d7f39095a3af5bd93b4bfd5b320fbd13bf76346a70197a619
author_run: chatgpt-thumbgate-20261215-browser
stamped_at: 2026-12-15T12:35:47Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-14-posthog-funnel/comprehension.md
report_sha256 comprehension: a77ebf74d2bbc34964629b20f1195a1eeabaca79189a9581b767457c368fe088
review adversarial: docs/designs/reviews/2026-12-14-posthog-funnel/adversarial.md
report_sha256 adversarial: 2a302d2be098b256e78eefd3961df8f90d25506de1cffc7725b9c36766d5f972
review readiness: docs/designs/reviews/2026-12-14-posthog-funnel/readiness.md
report_sha256 readiness: 2c5da3b736997abda5b4f05100dbe23fb0f13bd1c12625dec1066acfe7645586
-->
