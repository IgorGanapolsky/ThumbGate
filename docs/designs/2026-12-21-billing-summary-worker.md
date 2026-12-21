# Change: compute the hosted billing summary outside the web server

Status: draft 2026-12-21. Base: `main` at `e47f1c1`. Performance and robustness only: no change to prices, charges, checkout, access rules or how any billing number is computed.

## Problem

- On 2026-12-21 between 1:02 PM and 3:46 PM ET, and again at 4:33 and 4:38 PM ET, the production container of thumbgate.ai exited without a SIGTERM and Railway restarted it (12 unplanned restarts in the Railway runtime logs: a new "listening" line with no "[shutdown] SIGTERM received" before it). Visitors got 502 during each restart. Railway restarts a deployment at most 10 times (`railway.json`, `restartPolicyMaxRetries`), then leaves it down.
- Every restart coincided with overlapping `GET /v1/billing/summary` requests that ended in "connection reset by peer". 235 of them came from one address in under four hours, user agent `node`, in the request pattern of `scripts/revenue-status.js`: probe `/` and `/health`, then `window=all`, then one request per window when that fails, each abandoned after 45 seconds. `.claude/settings.json` starts that script at the beginning of every Claude Code session in a checkout of this repository.
- The route computes in the web server's own thread. `getBillingSummariesLive()` in `scripts/billing.js` first waits for Stripe reads (bounded at about 6 seconds) and then calls `getBillingSummary()` once per window. That call reads and parses the telemetry tail (8 to 64 MB depending on the window) and the whole funnel ledger synchronously. While it runs, nothing else is served: `/health` took up to 38 seconds and `/` up to 45 seconds in the same logs, and 85 `/health` requests took over 10 seconds that afternoon.
- A caller that disconnects does not stop the computation, so impatient callers pile up more work. Container memory rose from about 1 GB to between 2.3 and 4.5 GB around the restarts. The log holds no exit reason; running out of JavaScript heap is the likely one, not a proven one.
- Reproduced locally with an 83 MB telemetry ledger and five overlapping `window=all` callers: `/health` was blocked for 38 seconds and the server's peak memory was 1.9 GB of a 2.2 GB heap limit. With this change `/health` stayed at 2 ms, all five callers were answered in 8 seconds and the server peaked at 0.33 GB. (The local run froze but did not crash.)
- Timers inside the server cannot fix this: a blocked event loop fires no timers, so a deadline or a "fall back to the local summary" step only runs after the freeze, and that fallback is the same synchronous work.

## Goals and non-goals

- Goal: no number of `/v1/billing/summary` callers can freeze or end the web server.
- Goal: each such request is answered within about 40 seconds: 200 with the summary, or 503 with `Retry-After`.
- Goal: the same numbers as today for the same ledgers, window, time zone and `now`.
- Non-goal: making the computation itself faster, changing `scripts/billing.js`, or changing the callers.
- Non-goal: `/v1/dashboard` and `/v1/metrics/real`, which also parse ledgers in the server thread. They were called 3 and about 40 times that afternoon, finish in 1 to 15 seconds and are cached; they can move to the same runner in a later change.

## Plan

1. New `scripts/billing-summary-worker.js` with three exports.
   - `computeInChild(optionsByWindow, { timeoutMs, heapMb, modulePath })` forks this same file with `--billing-summary-child` and `--max-old-space-size=3072`, sends the resolved window options over IPC, and resolves with `{ window: summary }`. The child calls the unchanged `getBillingSummariesLive()` and exits. The parent kills it with SIGKILL after 120 seconds, and rejects on a non-result message, an error or an exit without a result. The child exits when the IPC channel closes, so it does not outlive the server. Its stderr is inherited, so a crash reason lands in the Railway log.
   - `createBillingSummaryRunner(overrides)` returns `{ get(optionsByWindow, scopeKey) }`. State is per window: a finished summary is reused for 2 minutes, or 15 seconds when its Stripe reconciliation was incomplete (`reconciliation.complete === false`); a summary that carries `error` is returned to its callers and not reused. A window already being computed is awaited, not computed again, so `window=30d` during a running `window=all` waits for that job. Windows that are neither cached nor in flight start one new job for all of them. Jobs run strictly one after another; at most 2 wait behind the running one, and a request that would add a third is refused at once. A request waits at most 40 seconds, then is refused while the job carries on, so the next request finds the result ready. The cache holds at most 32 window entries, oldest dropped first.
   - Every refusal is an error with `code: 'BILLING_SUMMARY_BUSY'`, `statusCode: 503` and `retryAfterSeconds: 30`. A failed child is logged with its reason and refused the same way; there is no fallback to computing in the server.
   - `billingSummaryWorkerEnabled(env)`: on when `RAILWAY_ENVIRONMENT` is set and the process is not under the Node test runner; `THUMBGATE_BILLING_SUMMARY_WORKER=1` or `0` overrides.
2. `src/api/server.js`: one runner per process. `loadBillingSummaries(optionsByWindow, parsed)` calls the runner when the worker is enabled and no tenant scope is active, otherwise `getBillingSummariesLive()` exactly as today. Both branches of the route (`window=all` and a single window) use it, after the existing key check and after the existing 400 checks. The scope key is the resolved time zone plus the raw `now` query value; the resolved options are not part of the key because they contain the current time and would never match. On `BILLING_SUMMARY_BUSY` the route sends a problem response with status 503 and a `Retry-After` header.
3. `config/openapi/openapi.yaml` and `adapters/chatgpt/openapi.yaml`: document the 503 on this path.
4. `package.json`: ship the new script (`files`), run the new test in `test:billing`. `tests/package-boundary.test.js`: size ceiling 14.23 to 14.25 MB; that file, `tests/public-core-boundary.test.js` and `tests/public-bundle-ratchet.test.js`: one more shipped file.
5. Tests, `tests/billing-summary-worker.test.js`: sharing, expiry, scope keys, one job at a time, refusal and recovery of capacity, wait limit then cached answer, partial and failed results, the enable switch; a real child that hangs and one that exhausts its heap; and the real server with a 30,000-row telemetry ledger: `/health` keeps answering while 8 `window=all` callers share one computation, and the worker's answer equals the in-process answer for a fixed `now`.

## Behaviour callers will see

- `scripts/revenue-status.js`: a 503 on `window=all` is neither 400 nor 404, so it reports the HTTP path as failed and tries its next source, as it does for the 502 it gets today. Its 45 second limit is above the 40 second wait.
- An answer can be up to 2 minutes old. `generatedAt` inside each summary is the time it was computed. The top-level `generatedAt` of a `window=all` response remains the response time. `runtimePresence` and `intakeQueue` are still built per request.

## Alternatives

- Deadline, cache and local fallback inside `scripts/billing.js` (open PR #6769): the deadline cannot fire while the thread is blocked, the fallback repeats the blocking work, and its cache key contains the current time, so two requests never share an entry.
- A `worker_threads` Worker: also frees the event loop and is cheaper to start, but a heap or native abort can still take the process with it, and `resourceLimits` does not cover off-heap strings. A process is the stronger wall, and `scripts/owner-admin.js` already uses one.
- Only rate-limiting or blocking the caller: the next caller would crash the site again.
- Raising the server's heap limit: delays the crash, keeps the freeze.
- Incremental aggregates in SQLite: the lasting speed fix, but a rewrite of how the numbers are computed, which this change must not touch.
- Serving stale answers while refreshing: fewer refusals, but older numbers without the caller knowing. Not needed for an operator report.

## Risks and mitigations

- Memory: the child has its own heap, capped at 3 GB, beside a server at about 1 GB, inside an 8 GB container. Only one runs at a time. If it dies, the caller gets 503 and the server stays up.
- First request after a quiet spell may get 503 if the computation takes over 40 seconds; the result is cached when it lands, so the retry succeeds. Measured in production, `window=all` took 42 to 52 seconds inside the busy server, including time spent waiting behind other requests; the wait counts in full toward the 40 seconds here.
- `getBillingSummariesLive()` caches Stripe checkout depth in memory for 5 minutes; a fresh child starts without it and reads it again, up to 12 list calls. At most one job runs at a time and complete answers are reused for 2 minutes, so this stays below what the repeated in-process calls did.
- Rollback: set `THUMBGATE_BILLING_SUMMARY_WORKER=0` on the service, or revert.

## Accepted trade-offs

- Answers up to 2 minutes old.
- A 503 that asks the caller to retry, instead of a slow 200.
- Two environments behave differently (hosted uses the child, local does not). The integration tests turn the child on against the real server, so the hosted path is tested.

## Detailed Implementation Plan

1. Write `tests/billing-summary-worker.test.js` and `scripts/billing-summary-worker.js` as in Plan steps 1 and 5.
2. Edit `src/api/server.js`: require the two exports beside `scripts/billing`, add the runner, `loadBillingSummaries()` and `sendBillingSummaryBusy()` above `buildLiveDashboardData()`, and use them in the `GET /v1/billing/summary` handler.
3. Edit both OpenAPI files, `package.json`, `tests/package-boundary.test.js`; add `.changeset/billing-summary-worker.md`.
4. Verify: `npm run test:billing`, `npm run test:api`, `node --test tests/package-boundary.test.js tests/test-suite-parity.test.js tests/api-operator-key-auth.test.js tests/crusoe-lead-and-welcome.test.js tests/e2e-product-flows.test.js tests/revenue-status.test.js`.
5. After deploy: no unplanned restart for 15 minutes in the Railway log, `/health` 200, `/` and `/pricing` 200, and `/health` staying fast while a summary is being computed.

## Files

- `scripts/billing-summary-worker.js`
- `src/api/server.js`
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
