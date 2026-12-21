# Change: compute the hosted billing summary outside the web server

Status: revised 2026-12-21 after the comprehension and adversarial reviews (no Blocker; Majors resolved in the text and code). Base: `main` at `e47f1c1`. Performance and robustness only: no change to prices, charges, checkout, access rules or how any billing number is computed.

## Problem

- On 2026-12-21 between 12:02 PM and 3:38 PM ET the production container of thumbgate.ai ended and was restarted by Railway 15 times outside a deploy (Railway runtime log: "Mounting volume" then "listening" again on the same deployment). Visitors got 502 during each restart. Railway restarts a deployment at most 10 times (`railway.json`, `restartPolicyMaxRetries`), then leaves it down; it kept coming back because the restarts were spread over six deployments (at most 3 on one), and each deployment starts a new count.
- Every restart coincided with overlapping `GET /v1/billing/summary` requests that ended in "connection reset by peer". 235 of them came from one address in under four hours, user agent `node`, in the request pattern of `scripts/revenue-status.js`: probe `/` and `/health`, then `window=all` (the three windows `today`, `30d` and `lifetime` in one answer) and, when that fails, one request per window through `railway run`, each abandoned after 45 seconds. `.claude/settings.json` starts that script at the beginning of every Claude Code session in a checkout of this repository.
- The route computes in the web server's own thread. `getBillingSummariesLive()` in `scripts/billing.js` first waits for Stripe reads (bounded at about 6 seconds) and then calls `getBillingSummary()` once per window. That call reads and parses the telemetry tail (8 to 64 MB depending on the window) and the whole funnel ledger synchronously. While it runs, nothing else is served: `/health` took up to 38 seconds and `/` up to 45 seconds in the same logs, and 85 `/health` requests took over 10 seconds that afternoon.
- A caller that disconnects does not stop the computation, so impatient callers pile up more work. Container memory rose from about 1 GB to between 2.3 and 4.5 GB around the restarts. The log holds no exit reason; running out of JavaScript heap is the likely one, not a proven one.
- Reproduced locally with an 83 MB telemetry ledger and five overlapping `window=all` callers: `/health` was blocked for 38 seconds and the server's peak memory was 1.9 GB of a 2.2 GB heap limit. With this change `/health` stayed at 2 ms, all five callers were answered in 8 seconds and the server peaked at 0.33 GB. (The local run froze but did not crash.)
- Timers inside the server cannot fix this: a blocked event loop fires no timers, so a deadline or a "fall back to the local summary" step only runs after the freeze, and that fallback is the same synchronous work.

## Goals and non-goals

- Goal: no number of `/v1/billing/summary` callers can freeze or end the hosted web server. (The route accepts only the two static service keys, admin and operator, which never run inside a tenant data scope; the tenant branch below is a safeguard, not a path callers can reach.)
- Goal: each such request is answered within about 40 seconds: 200 with the summary, or 503 with `Retry-After`.
- Goal: the same numbers as today for the same ledgers, window, time zone and `now`.
- Non-goal: making the computation itself faster, changing `scripts/billing.js`, or changing how often callers ask. One caller bug is fixed because the new answer would expose it (Plan step 3).
- Non-goal: `/v1/dashboard` and `/v1/metrics/real`, which also parse ledgers in the server thread. They were called 3 and about 40 times that afternoon, finish in 1 to 15 seconds and are cached; they can move to the same runner in a later change.

## Plan

1. New `scripts/billing-summary-worker.js` with four exports.
   - `computeInChild(optionsByWindow, { timeoutMs, heapMb, modulePath })` forks this same file with `--billing-summary-child` and `--max-old-space-size=3072`, sends the resolved window options over IPC, and resolves with `{ window: summary }`. The child calls the unchanged `getBillingSummariesLive()` and exits. The parent kills it with SIGKILL after 120 seconds, and rejects on a non-result message, an error or an exit without a result. The server kills its child when it exits normally; if the server is killed, the child stops once its current synchronous step ends and it sees the closed IPC channel. Its stderr is inherited, so a crash reason lands in the Railway log.
   - `createBillingSummaryRunner(overrides)` returns `{ get(optionsByWindow, scopeKey) }`. State is per window: a finished summary is reused for 2 minutes, or 60 seconds when a Stripe read was incomplete (`reconciliation.complete === false`, or a checkout lookup status of `partial` or `unavailable`), which is longer than the 30 second `Retry-After`; a summary that carries `error` is returned to its callers and not reused. A window already being computed is awaited, not computed again, so `window=30d` during a running `window=all` waits for that job. Windows that are neither cached nor in flight start one new job for all of them. Jobs run strictly one after another; at most 2 wait behind the running one, and a request that would add a third is refused at once. A request waits at most 40 seconds, then is refused while the job carries on, so the next request finds the result ready. The cache holds at most 32 window entries, oldest dropped first. After a job fails (child killed, crashed or timed out), its windows are refused for 30 seconds instead of starting another child.
   - Every refusal is an error with `code: 'BILLING_SUMMARY_BUSY'`, `statusCode: 503` and `retryAfterSeconds: 30`. A failed child is logged with its reason and refused the same way; there is no fallback to computing in the server.
   - `billingSummaryScopeKey(options, explicitNow)`: time zone, resolved local end date and the raw `now` query value. The local date makes `today` and `30d` start a new summary at local midnight. The full resolved options are not the key because they contain the current time and would never match.
   - `billingSummaryWorkerEnabled(env)`: on when `RAILWAY_ENVIRONMENT` is set and the process is not under the Node test runner; `THUMBGATE_BILLING_SUMMARY_WORKER=1` or `0` overrides.
2. `src/api/server.js`: one runner per process. `loadBillingSummaries(optionsByWindow, parsed)` calls the runner when the worker is enabled and no tenant scope is active, otherwise `getBillingSummariesLive()` exactly as today. Both branches of the route (`window=all` and a single window) use it, after the existing key check and after the existing 400 checks. On `BILLING_SUMMARY_BUSY` the route sends a problem response with status 503 and a `Retry-After` header.
3. `scripts/revenue-status.js`: the `railway run` snippet throws when an answer is not 2xx. Today it reads any JSON answer as a summary, so a 503 problem document would print as $0.00 of hosted revenue; a test runs the snippet against a 503.
4. `config/openapi/openapi.yaml` and `adapters/chatgpt/openapi.yaml`: document the 503 on this path.
5. `package.json`: ship the new script (`files`), run the new test in `test:billing`. `tests/package-boundary.test.js`: size ceiling 14.23 to 14.25 MB; that file, `tests/public-core-boundary.test.js` and `tests/public-bundle-ratchet.test.js`: one more shipped file.
6. Tests, `tests/billing-summary-worker.test.js`: sharing, expiry, scope keys including local midnight, the cooldown after a failed job, one job at a time, refusal and recovery of capacity, wait limit then cached answer, partial and failed results, the enable switch; a real child that hangs and one that exhausts its heap; and the real server with a 30,000-row telemetry ledger: `/health` keeps answering while 8 `window=all` callers share one computation, and the worker's answer equals the in-process answer for a fixed `now`.

## Behaviour callers will see

- `scripts/revenue-status.js`: a 503 on `window=all` is neither 400 nor 404, so it reports the HTTP path as failed and tries the per-window `railway run` snippet, then its local fallback, as it does for the 502 it gets today (with Plan step 3; before it, the snippet would have accepted the 503 body). Its 45 second limit is above the 40 second wait.
- An answer is reused for up to 2 minutes after its job finished, so the data in it can be older by the length of that job (and of a job it waited behind). `generatedAt` inside each summary is the time it was computed. The top-level `generatedAt` of a `window=all` response remains the response time. `runtimePresence` and `intakeQueue` are still built per request.

## Alternatives

- Deadline, cache and local fallback inside `scripts/billing.js` (open PR #6769): the deadline cannot fire while the thread is blocked, the fallback repeats the blocking work, and its cache key contains the current time, so two requests never share an entry.
- A `worker_threads` Worker: also frees the event loop and is cheaper to start, but a heap or native abort can still take the process with it, and `resourceLimits` does not cover off-heap strings. A process is the stronger wall, and `scripts/owner-admin.js` already uses one.
- Only rate-limiting or blocking the caller: the next caller would crash the site again.
- Raising the server's heap limit: delays the crash, keeps the freeze.
- Incremental aggregates in SQLite: the lasting speed fix, but a rewrite of how the numbers are computed, which this change must not touch.
- Serving stale answers while refreshing: fewer refusals, but older numbers without the caller knowing. Not needed for an operator report.

## Risks and mitigations

- Memory: the child has its own heap, capped at 3 GB, beside a server at about 1 GB, inside an 8 GB container. The runner has only one at a time; the owner console's own summary child (`scripts/owner-admin.js`, at most one) can run beside it. If it dies, the caller gets 503 and the server stays up.
- First request after a quiet spell may get 503 if the computation takes over 40 seconds; the result is cached when it lands, so the retry succeeds. Measured in production, `window=all` took 42 to 52 seconds inside the busy server, including time spent waiting behind other requests; the wait counts in full toward the 40 seconds here.
- `getBillingSummariesLive()` caches Stripe checkout depth in memory for 5 minutes; a fresh child starts without it and reads it again, up to 12 list calls. At most one job runs at a time and complete answers are reused for 2 minutes, so this stays below what the repeated in-process calls did. The limit of two parallel Stripe reads is per process, so the child has its own two.
- If the ledgers ever outgrow 3 GB of heap or 120 seconds, the route answers 503 every time and says why in the Railway log, starting at most one child per 30 seconds per window set; the site stays up.
- Rollback: set `THUMBGATE_BILLING_SUMMARY_WORKER=0` on the service, or revert.

## Accepted trade-offs

- Answers reused for 2 minutes.
- A 503 that asks the caller to retry, instead of a slow 200.
- Two environments behave differently (hosted uses the child, local does not). The integration tests turn the child on against the real server, so the hosted path is tested.

## Detailed Implementation Plan

1. Write `tests/billing-summary-worker.test.js` and `scripts/billing-summary-worker.js` as in Plan steps 1 and 6.
2. Edit `src/api/server.js`: require `billingSummaryScopeKey`, `billingSummaryWorkerEnabled` and `createBillingSummaryRunner` beside `scripts/billing`, add the runner, `loadBillingSummaries()` and `sendBillingSummaryBusy()` above `buildLiveDashboardData()`, and use them in the `GET /v1/billing/summary` handler.
3. Edit `scripts/revenue-status.js` and its test, both OpenAPI files, `package.json`, `tests/package-boundary.test.js`, `tests/public-core-boundary.test.js`, `tests/public-bundle-ratchet.test.js`; add `.changeset/billing-summary-worker.md`.
4. Verify: `npm run test:billing`, `npm run test:api`, `node --test tests/package-boundary.test.js tests/public-core-boundary.test.js tests/public-bundle-ratchet.test.js tests/test-suite-parity.test.js tests/api-operator-key-auth.test.js tests/crusoe-lead-and-welcome.test.js tests/e2e-product-flows.test.js tests/revenue-status.test.js`.
5. Deploy with one urgent dispatch of `deploy-railway.yml` (a broken buyer path), then the author checks: no unplanned restart for 15 minutes in the Railway log, `/health` 200, `/` and `/pricing` 200, and `/health` staying fast while a summary is being computed.

## Files

- `scripts/billing-summary-worker.js`
- `src/api/server.js`
- `scripts/revenue-status.js`
- `tests/revenue-status.test.js`
- `tests/billing-summary-worker.test.js`
- `tests/package-boundary.test.js`
- `tests/public-core-boundary.test.js`
- `tests/public-bundle-ratchet.test.js`
- `package.json`
- `config/openapi/openapi.yaml`
- `adapters/chatgpt/openapi.yaml`
- `.changeset/billing-summary-worker.md`
- `docs/designs/2026-12-21-billing-summary-worker.md`
- `docs/designs/reviews/2026-12-21-billing-summary-worker/` (`concepts_brief.md`, `comprehension.md`, `adversarial.md`, `readiness.md`)

<!-- design-review
verdict: GO
doc_sha256: b9bc5442e49176c7ac2880c26565b9b802f983da969da3c21de3602259e6cef3
author_run: claude-session-01XTbxEYYZfTggcnu3ijJxvX
stamped_at: 2026-12-21T20:55:49Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-21-billing-summary-worker/comprehension.md
report_sha256 comprehension: 530893ad05390a80c26ef8bebb7459afc62d7dd8f906a53ab26296cd7b7675ce
review adversarial: docs/designs/reviews/2026-12-21-billing-summary-worker/adversarial.md
report_sha256 adversarial: 1ed1d20d9511f4ff5cc79688e8a75e52f50150b974053a20e8fe013910f5cb11
review readiness: docs/designs/reviews/2026-12-21-billing-summary-worker/readiness.md
report_sha256 readiness: fcd4a96e73cbf9cdcd45e55378f2479c2bf1a020bfb097440922104c13f22efd
-->
