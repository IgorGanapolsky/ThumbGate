# Hosted PostHog funnel delivery

AGENT-3850 adds a hosted adapter in `scripts/posthog-telemetry.js`, connected by `src/api/server.js`. It mirrors a small set of accepted first-party observations. It does not load a browser SDK, add network behavior to shared CLI persistence, backfill old data, or report purchases.

## Configuration

| Variable | Meaning |
| --- | --- |
| `THUMBGATE_POSTHOG_ENABLED=1` | Explicitly enables the hosted adapter. Unset or `0` means no queue or network activity. |
| `POSTHOG_API_KEY` | Project ingestion token. Personal API keys are rejected. Never print or commit it. |
| `POSTHOG_HOST` | Exactly `https://us.i.posthog.com` or `https://eu.i.posthog.com`, matching the project. |
| `THUMBGATE_POSTHOG_OUTBOX_DIR` | Optional absolute persistent directory. Default: `posthog-outbox` inside the server's unscoped feedback directory. |

The production Docker image includes the worker through its existing `scripts/` copy. The public npm package excludes it, using the existing optional hosted-module loader. An explicitly enabled public package reports `unavailable` and sends nothing.

`POSTHOG_PROJECT_ID` and `POSTHOG_PERSONAL_API_KEY` are operator readback settings; the adapter does not use them. Tests and `NODE_ENV=test` disable real delivery. The project, ingestion token, source deployment and running build must each be verified independently. An environment-presence check is not proof of a working project.

## Event contract

All ordinary events have `is_test:false`, `event_time_basis:server_received`, `$geoip_disable:true`, and person processing disabled. The PostHog timestamp is the first-party server receipt time. CLI events are reported by clients; they are not authenticated proof that an install or block happened.

| Event | Origin | Meaning |
| --- | --- | --- |
| `cli_init` | `client_reported` | Opted-in CLI init with a global installation ID and session ID. The separate project-config init ping is excluded. |
| `first_block` | `client_reported` or `server_recorded` | CLI gate activation report, including the authenticated account route. Authentication does not independently verify the block. |
| `first_block_upsell_shown` | `client_reported` | CLI reports displaying the offer. |
| `first_block_upsell_skipped` | `client_reported` | CLI reports that the due offer could not be displayed. |
| `checkout_interstitial_shown` | `client_reported` | Browser reports rendering `/checkout/pro`. |
| `checkout_interstitial_cta_clicked` | `client_reported` | Browser reports clicking; this alone does not prove a Stripe session exists. |
| `stripe_redirect_started` | `server_recorded` | The server obtained a checkout URL and began redirecting. |
| `pro_checkout_direct_stripe` | `server_recorded` | The admitted direct-checkout route obtained a Stripe session URL. |

The public ping endpoint cannot submit server-only checkout events, purchases, or startup diagnostics. Internal, test, owner, CI, bot and demo observations are excluded. GPC/DNT still stops first-party persistence and mirroring. CLI opt-in remains unchanged: the server does not enable clients' telemetry.

Properties are fixed enums or bounded values: `capture_origin`, `identity_scope`, `event_time_basis`, `is_test`, optional `agent`, `platform`, numeric release `version`, `plan`, fixed `checkout_route`, and `minutes_since_install`. No email, command, gate ID, feedback text, raw installation/browser/session ID, URL query, UTM value, referrer, request header or user-agent string is mirrored.

### Identity limits

Distinct IDs use separate hashed namespaces for global CLI installation IDs and browser visitor IDs. No identity aliases or person profiles are created. Existing upsell links intentionally omit an installation ID, so this change cannot join the CLI and browser stages into a complete person-level install-to-checkout funnel. Count observed installations within the CLI namespace, and checkout observations within the browser namespace. Repeat init reports remain possible; event totals are not installation counts.

## Delivery and receipts

The adapter follows the [Capture v1 contract](https://posthog.com/docs/api/capture-v1). Every event and request gets its own UUID; both remain stable on retries. Attempts increment and request timestamps refresh. A single-event batch makes partial-result handling explicit. Redirects are refused, so the ingestion credential cannot follow an HTTP redirect.

The durable queue stores only minimized events, never the project token. Each queued record is bound to the original host/token fingerprint; changing the target cannot redirect old observations into another project. Files use mode `0600` and the directory `0700`.

- At most 1,000 pending records; overflow is reported as `queue_full`.
- A drain starts on server listening and every 30 seconds. Each pass handles at most 10 records. Request timeout: 3 seconds.
- Retries use exponential delay with jitter and honor `Retry-After`. They stop after 10 attempts or seven days. Expiry continues while delivery is paused; cleanup occurs during bounded drain passes.
- Temporary network failures, documented transient HTTP statuses and per-event `retry` results are retried. `ok`, `warning`, `drop`, unknown final results and malformed/missing `2xx` results are not resent.
- HTTP 402 or `events_over_quota` creates a durable quota pause. HTTP 401 pauses credentials. The adapter never changes billing limits or purchases capacity. Correct credentials through the existing secret-management path; a quota pause can be cleared by removing the local `pause.json` only after the available free allowance is independently verified. Do not raise a spend cap.
- Claims protect a record from concurrent consumers. A stale claim is recovered after one minute. Terminal outcomes are persisted before cleanup, and missing receipts are restored after a crash. Ambiguous network failures can still produce duplicate provider observations; this is not an exactly-once guarantee.

The existing operator/admin-gated `GET /v1/telemetry/export` response includes `posthog`: configuration, pending count, pause reason, the latest 1,000 minimized receipt counts, latest receipt and sanitized error label. `queryReadbackVerified` always remains false in this local status: the adapter cannot prove that a query sees the events.

## Live acceptance

An enabled server emits one private `thumbgate_posthog_started` event when its adapter starts. It has a separate per-process diagnostic identity, `is_test:true`, `capture_origin:server_diagnostic`, `identity_scope:diagnostic`, and a validated `build_sha` when available. It carries no customer data. Exclude `is_test:true` from every funnel and customer metric.

Verify the deployed build and query this startup event in the intended PostHog project. Match its build SHA and receipt UUID. A `200` capture response alone is insufficient: PostHog documents that a well-formed token for no matching project can receive `ok` without stored events. Customer stages remain pending until genuine eligible observations arrive; do not manufacture them or infer revenue from checkout activity.

## Focused verification

`node --test tests/posthog-telemetry.test.js` uses injected transports and temporary directories. It covers privacy, identity, provenance, response outcomes, retries, concurrent claims, quota pauses, expiry, corruption and crash receipts. It sends no real analytics. The test is included in `npm run test:api`.
