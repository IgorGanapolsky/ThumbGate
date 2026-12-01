# Warm gate-check daemon and cold-vs-warm verdict diff

Status: built in PR #5498, reviewed here before merge. Author: Claude (Elephant). Date: 1 Dec 2026.
Brief: [concepts_brief.md](reviews/2026-12-01-warm-gate-daemon/concepts_brief.md). Owner: Igor Ganapolsky (GitHub `IgorGanapolsky`).

Note on order: the code in PR #5498 was written before the design-review gate (`docs/designs/2026-12-01-design-review-gate.md`) landed on `main` the same day. This doc describes that code as it stands, so the Goldfish review the design that would ship, and any Blocker they find is fixed in code before merge.

## Overview

Every Claude Code PreToolUse hook runs `thumbgate gate-check` (`bin/cli.js`) as a new Node process. This design adds (1) a harness that replays a fixed corpus of tool calls through a cold process per call and through a warm path and requires byte-identical verdicts, (2) an opt-in daemon (`THUMBGATE_GATE_DAEMON=1`) that keeps the gate engine loaded and answers hooks over a Unix socket, falling back to today's cold path on any failure, and (3) a latency bench. No gate rule and no line of `scripts/gates-engine.js` or `scripts/gate-check-core.js` changes.

## The Problem

1. Each tool call an agent makes pays the hook's start-up cost. Measured with `npm run bench:hooks` (`scripts/hook-latency-bench.js`, Linux, Node 22, 30 runs): Node's own start is 22 ms p50; a cold `gate-check` is 141 ms p50 and 178 ms p95; the same evaluation inside an already-running process is about 9 ms. About 94% of a hook call is process start, loading about 430 modules and first-run JIT, not gate logic. An agent session makes hundreds to thousands of tool calls, so this is seconds to minutes of added wait per session.
2. The owner asked to apply the ideas in Anthropic's post on moving the Messages API to Rust (anthropic.com/research/migrating-api-to-rust). Its main lessons: verify a new path by comparing its output with the old one on the same inputs, report mismatches without user content, measure before rewriting (a partial rewrite gave them 8 to 10%), and roll out in stages. A Rust port of the gate logic here could save at most the ~9 ms of logic, so the language is not the bottleneck; process start is.
3. Any faster path is a new way to compute a security verdict. Without a check that it decides exactly what the cold path decides, a cache or stale module state could turn a deny into an allow.

## Goals

- With the daemon on, a hook call costs well under the cold 141 ms p50 (measured: 55 to 64 ms p50 through the real CLI process; the remainder is the client's own Node start).
- Every verdict through the warm in-process path and through the daemon is byte-identical to the cold path on the corpus (`npm run gate:diff`, `--against=warm|daemon`). Both deny and allow outcomes must occur in the corpus so an allow-everything path cannot pass.
- A daemon that is missing, slow (3 s), crashed or refusing never changes a verdict: the client answers cold.
- Default behaviour is unchanged. Without the env var, `gate-check` adds one `require` and an env check.

## Non-Goals

- Rewriting gate logic in Rust or any other language.
- Turning the daemon on by default. That is a separate PR after dogfooding.
- Windows. The daemon is off there; the cold path runs.
- Defending against another local process running as the same user. That process can already edit `~/.thumbgate` state and the hook configuration.

## Technical Plan (Architecture)

### Verdict diff harness

`scripts/gate-verdict-diff.js` (`npm run gate:diff`) builds a sandbox per run: a fresh HOME, a fresh git project, `THUMBGATE_STATE_DIR` inside the sandbox, and every inherited `THUMBGATE_*`, `XDG_*` and `CODEX_SANDBOX` variable removed. It replays `tests/fixtures/gate-verdict-corpus.json` (39 tool calls: safe reads, force-push, hard reset, recursive delete, secrets, self-protection edits, MCP merges, cloud deletes, repeats that exercise warn budgets) plus file operations between calls that write, edit and delete a learned lesson check, so stale state in a warm process would change a verdict. Each call runs once through a cold `bin/cli.js gate-check` process and once through the path under test, in its own sandbox. Paths are normalized (with and without the leading slash) before comparing. A mismatch is reported only as a fingerprint: step, tool, whether the decision or only the context differs, both decisions, first differing byte offset and both lengths. No command or file text is printed.

### Warm evaluation

`scripts/gate-check-warm.js` exports `evaluateInContext({input, env, cwd}, afterEvaluate)`. It replaces `process.env` with the caller's env (deleting keys the caller lacks), changes to the caller's cwd, calls `evaluateGateCheck` from `scripts/gate-check-core.js`, runs `afterEvaluate` in that same context, and restores the daemon's own env and cwd in a `finally`. Requests are serialized through one promise queue because env and cwd are process-global.

### Daemon and client

- `bin/cli.js`: before loading anything else, if `argv[2] === 'gate-check'` and `daemonEnabled()`, hand off to `scripts/gate-daemon-client.js` and return.
- `scripts/gate-daemon-client.js`: reads the hook input from stdin and sends one NDJSON line `{input, env, cwd, clientMs}` to the socket. On a reply with `output`, print it. On no daemon, a 3 s timeout, a parse error or an `error` reply: start a daemon (detached, the caller's env), run the runtime auto-update check that the cold path runs, evaluate cold in this process, print, and record hook timing.
- Socket name: `<runDir>/gate-<codeStamp>-<contextKey>.sock`. `runDir` is `THUMBGATE_RUN_DIR` or `~/.thumbgate/run`. `codeStamp` hashes the package root and the size and mtime of `package.json`, `bin/cli.js`, `scripts/gate-check-core.js`, `scripts/gates-engine.js`, `scripts/gate-check-warm.js`, `scripts/gate-daemon.js` and `config/gates/default.json`, so an upgrade or a source edit to those files points calls at a new daemon. `contextKey` hashes HOME, USERPROFILE, CODEX_SANDBOX, XDG_STATE_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, CLAUDE_PROJECT_DIR (or cwd), and every `THUMBGATE_*` variable, because `scripts/gates-engine.js` fixes its state directory from the environment once, at module load.
- `scripts/gate-daemon.js`: creates the run dir 0700, refuses one owned by another user, listens on the socket and sets it 0600. For each request it recomputes the socket path from the request's env and cwd; if that is not its own socket it replies `context mismatch` (the client then answers cold). Otherwise it runs `evaluateInContext`, records hook timing and schedules the runtime auto-update check, and replies `{output}`. `{"op":"stats"}` returns served, errors, refused, start time and pid. It exits after 10 idle minutes (`THUMBGATE_GATE_DAEMON_IDLE_MS`) and on SIGTERM/SIGINT, unlinking its socket. A stale socket file (nothing answers) is unlinked on start; a live one makes the new daemon exit.

### Bench

`scripts/hook-latency-bench.js` (`npm run bench:hooks`) reports p50 and p95 for the Node floor, cold `gate-check`, warm in-process evaluation (after one discarded warm-up) and the daemon through the real CLI. It fails if any spawned child errors or exits non-zero.

## Alternatives Considered

1. **Rust (or another compiled) port of the gate engine.** Saves at most the ~9 ms of logic per call, against a rewrite of the whole rule engine and its verification. Rejected on the measurements.
2. **Lean entry point that skips `bin/cli.js`.** Measured 5 to 10 ms saved. Rejected: small gain, a second entry point to keep in sync.
3. **Node snapshot or bundling to cut module load.** Would still pay process start and JIT on every call, and changes the build. Not pursued now; can stack with the daemon later.
4. **One daemon per user serving every project, re-reading state paths per request.** Would require changing how `scripts/gates-engine.js` computes its state directory (module-level today). Rejected for this change because it edits gate logic; the context-keyed socket gets the same safety without touching it, at the cost of one daemon per project and setting.
5. **Default-on now.** Rejected: staged rollout is the lesson being applied.

## Accepted trade-offs

- `codeStamp` covers the files that decide verdicts in a published package, not every module the engine requires. In a source checkout, editing another required module keeps the old daemon until it idles out or is stopped (`pkill -f thumbgate-gate-daemon`). Published installs change `package.json` on every upgrade, which changes the stamp.
- `PROVEN_LESSON_GATE_IDS` in `scripts/gates-engine.js` only grows within one process. A proven lesson check removed while a daemon runs can keep its gate until the daemon restarts. This errs stricter, never looser, and the corpus removes a proven check mid-run with verdicts still matching.
- The client still pays Node's own start (22 ms floor plus the client's small module set), so the daemon gets about 2.5x, not the 15x of in-process evaluation.
- The corpus contains literal force-push and skip-hooks commands because they are what the gates must block. The ship gate's content scan flags them and marks the PR `needs-igor`; obfuscating them was rejected.

## Files

- `bin/cli.js`
- `scripts/gate-check-warm.js`
- `scripts/gate-daemon-client.js`
- `scripts/gate-daemon.js`
- `scripts/gate-verdict-diff.js`
- `scripts/hook-latency-bench.js`
- `tests/fixtures/gate-verdict-corpus.json`
- `tests/gate-verdict-diff.test.js`
- `tests/gate-daemon.test.js`
- `tests/package-boundary.test.js`
- `package.json`
- `.changeset/gate-verdict-diff.md`
- `.changeset/gate-check-daemon.md`

## Detailed Implementation Plan

1. Add `scripts/gate-check-warm.js` (env/cwd swap and serialization) and `scripts/gate-verdict-diff.js` with the corpus. Test: `tests/gate-verdict-diff.test.js` requires 100% cold-vs-warm match, both deny and allow present, a learned check's deny/allow/allow sequence, no text in fingerprints, and path normalization for both spellings.
2. Add `scripts/gate-daemon.js`, `scripts/gate-daemon-client.js` and the `bin/cli.js` fast path. Test: `tests/gate-daemon.test.js` checks opt-in parsing and Windows off; cold-vs-daemon diff at 100% with the daemon answering every call; with no daemon, the first call answers cold and starts one, the run dir is 0700 and the socket 0600, the second call is answered by the daemon with the same decision, a request from another HOME is refused, and stats show served 1, refused 1; `contextKey` changes with HOME, XDG, project, `THUMBGATE_*` and cwd.
3. Add `scripts/hook-latency-bench.js`, the `bench:hooks`, `gate:diff` and `test:gate-verdict-diff` scripts, add the last to `npm test`, and add the three runtime files to the package `files` list. Raise the package-boundary file and size caps by the measured amounts.
4. Changesets: patch for the diff harness, minor for the opt-in daemon.
5. After merge and release: enable `THUMBGATE_GATE_DAEMON=1` on the owner's Mac, keep `gate:diff --against=daemon` at 100%, and flip the default only in a separate reviewed PR.

## Verification

1. `node --test tests/gate-verdict-diff.test.js tests/gate-daemon.test.js` passes.
2. `node scripts/gate-verdict-diff.js` and `node scripts/gate-verdict-diff.js --against=daemon` report 39/39 identical, 0 decision mismatches.
3. `node scripts/hook-latency-bench.js` reproduces the numbers above within noise.
4. Existing CLI gate-check suites (for example `tests/catastrophic-default-deny.test.js`, `tests/bulk-destroy-gates.test.js`, `tests/audit-decision-line.test.js`) pass unchanged, since the default path is unchanged.
