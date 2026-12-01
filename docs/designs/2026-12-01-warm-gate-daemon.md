# Warm gate-check daemon and cold-vs-warm verdict diff

Status: revision 4. Revision 3 passed comprehension, adversarial (round 2) and readiness, and part 1 merged as PR #5498. This revision resolves adversarial round 2's five Majors and six Nits in the design, for part 2a (this change) and part 2b, and goes through a fresh round of all three reviews. Author: Claude, the "Elephant" (the session with full project context that wrote the design). Reviewers are "Goldfish": fresh subagents with no conversation history (Google's Elephant-Goldfish Model, see `docs/designs/2026-12-01-design-review-gate.md`). Date: 1 Dec 2026.
Brief: [concepts_brief.md](reviews/2026-12-01-warm-gate-daemon/concepts_brief.md). Owner: Igor Ganapolsky (GitHub `IgorGanapolsky`).

Note on order: the first version of the code in PR #5498 was written before the design-review gate landed on `main` the same day. Revision 1 of this doc described that code; the review findings were fixed in code before merge. Revision 4 was written after the part 2 code was drafted against it, and describes that code.

## Overview

Every Claude Code PreToolUse hook runs `thumbgate gate-check` (`bin/cli.js`) as a new Node process, which decides whether the agent's tool call is allowed. This design adds (1) a harness that replays a fixed corpus of tool calls through a cold process per call and through a warm path and requires the same verdicts, (2) an opt-in daemon (`THUMBGATE_GATE_DAEMON=1`) that keeps the gate engine loaded and answers hooks over a Unix socket, falling back to today's cold path on any failure, and (3) a latency bench. No gate rule changes. `scripts/gate-check-core.js` does not change; `scripts/gates-engine.js`, `scripts/secret-scanner.js` and `scripts/project-scope.js` each gain one exported cache-reset function that only the warm evaluator calls, so a cold process runs exactly as before.

## Delivery in three parts

The repository caps a PR at 1,000 changed lines (`scripts/pr-size-check.js`), and the full change is about 2,000. Each part is a separate PR, and each one that changes gate-logic files edits this doc and passes its own review round:

- **Part 1 (PR #5498, merged): measurement and verification only.** `scripts/gate-verdict-diff.js` (cold vs warm), `scripts/gate-check-warm.js`, the `clearLocalProjectCache` export in `scripts/project-identity.js`, `scripts/hook-latency-bench.js` (floor, cold and warm rows), the corpus and `tests/gate-verdict-diff.test.js`. No hook path changed.
- **Part 2a (this change): warm-evaluator state.** The cache resets and mechanical state audit under Module state (adversarial round 2 Major 4), cancellation re-checked after `setImmediate` (part of Major 2) and a cwd that cannot be entered refused (Nit 4). Files: `scripts/gate-check-warm.js`, the three reset exports, `tests/gate-warm-state.test.js`, `package.json` (test script). Still no hook path change: the warm evaluator is used only by the diff harness until part 2b.
- **Part 2b (next PR): the opt-in daemon.** `scripts/gate-daemon.js`, `scripts/gate-daemon-client.js`, the `bin/cli.js` fast path, `gate:diff --against=daemon`, the bench's daemon row, `tests/gate-daemon.test.js` and the package `files` entries, as specified below, including the fixes for Majors 1, 2, 3 and 5 and Nits 1, 2, 3, 5 and 6.

## Background

- **Verdict.** `gate-check` prints one JSON line. For a decision it is `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny"|"ask"|"allow","permissionDecisionReason":"…"}}`; for a warning only, the same object with `additionalContext` text and no decision. No decision means allow. The reason and context text include counters such as "History: blocked 1×".
- **Lesson checks.** A user's thumbs-down can become a check in `<project>/.thumbgate/lesson-checks.json` that blocks a matching command. A check whose prevention has been confirmed is "proven"; the engine adds proven checks to its gate list and records their ids in the module-level set `PROVEN_LESSON_GATE_IDS`.
- **State.** `scripts/gates-engine.js` picks its state directory (block counters, warn budgets, approvals, audit log) from `THUMBGATE_STATE_DIR`, `XDG_STATE_HOME`, `CODEX_SANDBOX` (with the temp dir) or HOME, once, when the module loads.
- **Bookkeeping after the verdict.** Each `gate-check` also appends a timing line (`recordHookTiming`, `scripts/proof-scorecard.js`) and schedules the runtime auto-update check (`scripts/runtime-auto-update.js`: reads one file, and at most once per 24 h starts a detached `npm view`). Neither feeds the verdict.

## The Problem

1. Each tool call pays the hook's start-up cost. Measured with `npm run bench:hooks` (`scripts/hook-latency-bench.js`, Linux, Node 22, 15 to 30 runs): Node's own start is 22 ms p50; a cold `gate-check` is 141 ms p50 and 170 to 178 ms p95; the same evaluation inside an already-running process is about 9 to 11 ms p50. About 94% of a hook call is process start, loading about 430 modules and first-run JIT, not gate logic. An agent session makes hundreds to thousands of tool calls.
2. The owner asked to apply the ideas in Anthropic's post on moving the Messages API to Rust (anthropic.com/research/migrating-api-to-rust): verify a new path by comparing it with the old one on the same inputs, report mismatches without user content, measure before rewriting (a partial rewrite gave them 8 to 10%), and roll out in stages. A Rust port of the gate logic could save at most the ~9 ms of logic; process start is the bottleneck.
3. Any faster path is a new way to compute a security verdict. Without a check that it decides what the cold path decides, a cache or stale module state could turn a deny into an allow.

## Goals

- With the daemon on, a hook call costs well under the cold 141 ms p50 (measured: 55 to 64 ms p50 through the real CLI process; the rest is the client's own Node start).
- On the corpus, every output through the warm path and through the daemon equals the cold output byte for byte, after the two sandbox roots (HOME and project path, which differ because each side runs in its own sandbox) are replaced with placeholders. The corpus must produce both deny and allow, so an allow-everything path cannot pass.
- Outside the corpus, every known difference from the cold path is stricter or audit-only, never looser. The known differences are listed under Module state and Accepted trade-offs.
- A daemon that is missing, stuck, crashed, refusing, untrusted or running stale code never decides a verdict: the client answers cold.
- Default behaviour is unchanged. Without the env var, `gate-check` adds one `require` of `scripts/gate-daemon-client.js` and an env check.

## Non-Goals

- Rewriting gate logic in Rust or any other language.
- Turning the daemon on by default. That is a separate reviewed PR after dogfooding.
- Windows. The daemon is off there; the cold path runs.
- Defending against processes of the same user. They can already edit `~/.thumbgate` and the hook configuration, and read the daemon's environment through the OS.

## Technical Plan (Architecture)

### Verdict diff harness

`scripts/gate-verdict-diff.js` (`npm run gate:diff`) creates one sandbox per side of the comparison: a fresh HOME, a fresh git project, `THUMBGATE_STATE_DIR` inside the sandbox, and every inherited `THUMBGATE_*`, `XDG_*` and `CODEX_SANDBOX` variable removed. It replays `tests/fixtures/gate-verdict-corpus.json` through both sides in order: 39 tool calls (safe reads; force-push, hard reset and recursive delete; secret-looking writes; self-protection edits, meaning edits to ThumbGate's own hook and config files; MCP merge and cloud delete tools; repeated warn-only calls that use up the once-per-session warn budget) with file operations between calls that write, edit and delete a lesson check, so stale state in a warm process would change a verdict. The cold side spawns `bin/cli.js gate-check` per call; the other side is a warm worker (`--against=warm`) or the daemon through the real CLI (`--against=daemon`). A mismatch is reported only as a fingerprint: step, tool, whether the decision differs or only the text, both decisions, first differing byte offset and both lengths. No command or file text is printed.

### Warm evaluation

`scripts/gate-check-warm.js` exports `evaluateInContext({input, env, cwd}, afterEvaluate, isCancelled)`. Requests are serialized through one promise queue because env and cwd are process-global. When a request reaches the front of the queue it first yields once (`setImmediate`), so a close event already waiting for that request's connection is delivered, then: if `isCancelled()` is true it returns null and runs nothing; otherwise it replaces `process.env` with the caller's env (deleting keys the caller lacks), changes to the caller's cwd (a cwd that cannot be entered rejects the request, since a cold hook process could not start there; the daemon then answers with an error and the client evaluates cold), clears the per-process caches listed under Module state, calls `evaluateGateCheck` from `scripts/gate-check-core.js`, runs `afterEvaluate` (bookkeeping) in that same context, and restores the process's own env and cwd in a `finally`.

Leftover async work: a timer or promise the engine starts and does not await (for example a detached telemetry send) can run after the `finally`, under the next request's env or the process's own. None of these feeds a verdict; they are bookkeeping, and the state audit below classifies every module-level value they touch.

### Module state

A cold process starts with empty module state; the warm process does not. The audit is mechanical: `tests/gate-warm-state.test.js` evaluates two calls in-process, then scans every loaded file under `scripts/` and `src/` for module-level `let`/`var` bindings and for module-level `const` Maps, Sets, objects and arrays that the file mutates. Each of the 32 entries found is listed in the test with its class, and a new entry fails the test until someone classifies it. The classes:

- **Reset per request** (5 entries in 4 modules): `scripts/gate-check-warm.js` calls one reset export per module before each request, listed in its `PROCESS_CACHE_RESETS`, and the test checks every entry of this class has one. `project-identity`'s `localProjectCache` (keyed only by the repository's git config, while a new process also re-checks global git config and `GIT_CONFIG_*`); `project-scope`'s `CWD_CACHE`, `diskCache` and `diskCacheLoaded` (new export `clearMemoryCache`; the disk cache file itself is left alone, so the next lookup reads it as a new process would); `secret-scanner`'s `cachedSonarInstalled` (new export `resetSonarInstallCache`; Sonar may have been removed or `PATH` may differ, which could be looser); `gates-engine`'s `readOnlyToolCache` (new export `resetReadOnlyToolCache`; `THUMBGATE_MCP_POLICY_PATH` can point outside the package, where the freshness check does not look).
- **Keyed by every input** (8): caches keyed by path plus file stamp (`diskIdentityCache`, `executableHashCache`, `gitToplevelCache` by cwd plus git stamp, the receipt signer caches), by catalog path, by model id, or a WeakMap keyed by the object it describes.
- **Only from watched files** (2): `PROVEN_LESSON_GATE_IDS` and `HARD_DENY_GATE_KEYS` grow from gate files, which the daemon's freshness check covers; growth is stricter, see Accepted trade-offs.
- **Never in the verdict** (17): warn-once and audit-once flags whose text goes to stderr or the audit log (`warnedInvalidGatePatterns`, `AGENT_IDENTITY_WARNED`, `advisoryWarnings`, `mlDsaWarned`), telemetry dedupe (`shippedGateIds`), lazily loaded libraries and their loaders, test hooks never set on the hook path, a property of the Node binary (`mlDsaSupportCache`), and write-side bookkeeping in `feedback-loop` that gate-check does not read.

Paths fixed when `gates-engine.js` loads (the state dir) are not module state the audit can reset; the daemon serves only requests whose path-deciding env maps to its own socket (context key below).

### Daemon and client

- **Entry.** `bin/cli.js`: before loading anything else, if `argv[2] === 'gate-check'` and `daemonEnabled()` (env `THUMBGATE_GATE_DAEMON` is `1`, `true`, `on` or `yes`, case-insensitive, and the platform is not Windows), hand off to `scripts/gate-daemon-client.js` and return.
- **Socket name.** `<runDir>/gate-<codeStamp>-<contextKey>.sock`. `runDir` is `THUMBGATE_RUN_DIR` or `~/.thumbgate/run`. `codeStamp` hashes the package root and the size and mtime of `package.json`, `bin/cli.js`, `scripts/gate-check-core.js`, `scripts/gates-engine.js`, `scripts/gate-check-warm.js`, `scripts/gate-daemon.js` and `config/gates/default.json`. `contextKey` hashes HOME, USERPROFILE, CODEX_SANDBOX, TMPDIR, TMP, TEMP, XDG_STATE_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, CLAUDE_PROJECT_DIR (or the cwd when unset), and every `THUMBGATE_*` variable. Other env (`PATH`, `GIT_DIR`, `GIT_CONFIG_*`) is not in the key: it travels with each request and is swapped in per request.
- **Trust (client side).** The client sends the hook input and its full environment and prints the reply as the verdict, so before connecting it checks: the run dir is a real directory (`lstat`, not a symlink), owned by the current uid, with no group or other bits; every ancestor of the run dir, both along the path as written (each component `lstat`ed; a symlink there must be owned by root or the user) and along its resolved path, is owned by root or the user and is not group- or other-writable unless sticky (like `/tmp`), so nobody else can rename or replace a directory between the check and the connect; and the socket is a socket owned by the current uid. If the run dir is missing it creates it 0700. If any check fails it answers cold, starts nothing, and prints one line to stderr per process naming the refused run dir. The daemon applies the same ancestor rule before it listens, and `stopDaemon` (tests, bench) applies the client check before signalling the pid a socket reports.
- **Client flow.** Read the hook input from stdin, send one NDJSON line `{input, env, cwd, clientMs}`, wait for the reply. On `{output}`: print it. On anything else (no socket, untrusted, refused connection, `{error}` reply, timeout): run the auto-update check, evaluate cold in this process, print, record timing, and only then start a daemon (so its module loading does not slow this answer).
- **Reply timeout: 20 s** (`THUMBGATE_GATE_DAEMON_TIMEOUT_MS` overrides it for tests). The engine has synchronous waits a cold process also pays: `gh pr view` 5 s, the cloud CLI check 8 s per call, the Sonar check 5 s plus a 10 s scan, a few `git` calls at 2 s each, and the metric-gate race at 3 s. One request rarely hits more than one, so 20 s is above any single evaluation; a request queued behind a slow one can still exceed it, which is the double-evaluation trade-off below. A stuck daemon delays one call by at most 20 s plus the cold path.
- **Stuck daemon.** At listen the daemon writes its pid to `<sock>.pid` (0600, exclusive create). If the request was sent and no reply came in time, the daemon accepted the connection (so it was alive) and then stopped answering: a long synchronous call or a CPU-bound loop, which also stops its idle timer. The client checks the socket still has the identity it connected to (device, inode and birth time, so a reused inode number is not mistaken for it), reads the pid file if it is a regular file owned by the current uid in the trusted run dir, sends that pid SIGKILL, and removes the socket and pid file. New calls then start a fresh daemon.
- **Start.** The client spawns `scripts/gate-daemon.js --socket=<path>` detached, with the caller's env, stderr appended to `<runDir>/daemon.log` (0600) so warnings a cold process would print are kept, and process title `thumbgate-gate-daemon`. Cap: before spawning it connects to every daemon socket in the run dir in parallel (200 ms each); a socket that refuses the connection (its daemon died, or every daemon before a reboot) is removed with its pid file, and the client does not spawn when 8 or more answer or are still accepting (measured RSS: about 68 MB per daemon).
- **Daemon.** Creates the run dir 0700, refuses one that is a symlink, not a directory, owned by another user or under an unsafe ancestor, listens, sets the socket 0600 and writes the pid file. Per request, in order:
  1. `{"op":"stats"}` returns served, errors, refused, cancelled, start time and pid.
  2. Code freshness, on every request: it stats every file in `require.cache` and every JSON file in the package's `config/` and `config/gates/`, against the size and mtime recorded when each was first seen. Files a request loads are recorded right after it; a file whose mtime is at or after that request's start is recorded as changed, since it may have been read mid-write, so the next request finds it stale. On any change the daemon gives up its socket name, replies `{error: "stale code"}` and exits; the client answers cold and starts a daemon that loads the current files.
  3. Context: it recomputes the socket path from the request's env and cwd. A client always picks the socket from its own context, so a mismatch means a hand-written or misrouted request; the daemon replies `{error: "context mismatch"}` and counts it.
  4. Evaluate with `evaluateInContext`, passing `isCancelled` = "the client's connection has closed", so a request the client gave up on while queued is dropped (`{error: "cancelled"}`). Bookkeeping (timing, auto-update check) runs in the request's context.
- **Exit.** After 10 idle minutes (`THUMBGATE_GATE_DAEMON_IDLE_MS`), on SIGTERM/SIGINT, or on stale code. It removes its socket name and pid file only if the name still has the identity recorded at listen, so it never removes a newer daemon's socket. A stale socket file nobody answers on is removed at start; a live one makes the new daemon exit.
- **Kill switch and diagnosis.** Unset `THUMBGATE_GATE_DAEMON` (next call is cold); `pkill -f thumbgate-gate-daemon` stops all daemons; `<runDir>/daemon.log` holds their stderr; `npm run gate:diff -- --against=daemon` re-checks parity.

### Bench

`scripts/hook-latency-bench.js` (`npm run bench:hooks`) reports first-call, p50 and p95 for the Node floor, cold `gate-check`, warm in-process evaluation (after one discarded warm-up) and the daemon through the real CLI. It fails if any spawned child errors or exits non-zero, if the daemon does not start, or if the daemon did not answer every measured call (so cold fallbacks are never reported as daemon numbers).

## Risks and Mitigations

| Risk | Mitigation | Test |
| --- | --- | --- |
| Another local user plants a socket or symlink, or swaps a directory on the way to the run dir, and forges verdicts or collects the hook's environment | Client checks run dir, socket and every ancestor (lexical and resolved); daemon refuses the same; default run dir is under HOME | 2b: open (0755) run dir answers cold and starts nothing; symlinked run dir refused; private run dir under a 0777 parent refused, under a sticky or 0755 parent accepted, daemon refuses it too |
| Stale code: a source or config file changes while a daemon runs | Freshness check on every request over every loaded file and config JSON, files changed during their load count as stale; code stamp in the socket name | 2b: a changed loaded module is detected on the next check |
| Wrong state dir or project: a request from another context | Context key in the socket name; daemon refuses mismatches | 2b: request from another HOME refused |
| Env or cwd leaking between requests, or module state differing from a new process | One-at-a-time queue, full env replacement, restore in `finally`, per-request cache resets, mechanical state audit | 2a: state audit; unenterable cwd refused. 2b: 6 parallel requests match cold; 12 calls interleaving two cwds and `GIT_DIR`, `PATH`, `GIT_CONFIG_*` against one daemon match cold; corpus diff 39/39 |
| Stuck or CPU-bound daemon | 20 s timeout, then SIGKILL by its pid file and removal of its socket name, cold answer | 2b: a never-replying socket answers cold and a fresh daemon takes the name; a holder process is killed by pid and its files removed |
| Double side effects when a client gives up mid-evaluation | Queued requests on a closed connection are dropped; a stuck daemon is killed so it cannot finish later | 2b: a request whose client hung up while queued is counted cancelled and not served |
| Too many daemons, or dead sockets blocking new ones | Cap of 8 live daemons by probing; dead sockets removed; 10-minute idle exit; ~68 MB each | 2b: a killed daemon's socket is not counted and is removed |
| Secrets in the daemon's long-lived env | Same uid only (0700 dir, 0600 socket and pid file, client checks); env is replaced per request and restored | Non-goal: same-user processes |

## Alternatives Considered

1. **Rust (or another compiled) port of the gate engine.** Saves at most the ~9 ms of logic per call. Rejected on the measurements.
2. **Lean entry point that skips `bin/cli.js`.** Measured 5 to 10 ms saved. Rejected: small gain, a second entry point to keep in sync.
3. **Node snapshot or bundling.** Still pays process start and JIT on every call. Not pursued now; could stack with the daemon.
4. **A client that does not start Node** (a small compiled binary, or `nc`/`socat`). Would cut most of the remaining ~55 ms. Rejected for now: a native binary per platform in an npm package, and shell tools are not on every machine. Revisit after the default flip.
5. **launchd or systemd socket activation.** The OS would own the socket and its permissions. Rejected for now: per-OS setup in `thumbgate init`, and it does not help Linux containers without systemd. The client-side trust check gives the same guarantee for the default run dir.
6. **One daemon per user serving every project, re-reading state paths per request.** Needs a change to how `scripts/gates-engine.js` computes its state directory. Rejected because it edits gate logic; the context-keyed socket gets the same safety without touching it.
7. **Default-on now.** Rejected: staged rollout is the lesson being applied.

## Accepted trade-offs

Adversarial round 2 findings and where each is resolved:

- Major 1 (run-dir ancestors could be swapped): ancestor walk in client and daemon, part 2b.
- Major 2 (engine waits longer than 4.5 s; cancellation rarely triggers): 20 s timeout with the waits listed, cancellation after `setImmediate` (2a) and a cancellation test (2b).
- Major 3 (CPU-bound daemon never exits; cap counted socket files): pid-file kill and probe-based cap, part 2b.
- Major 4 (unlisted module state): resets and mechanical audit, part 2a.
- Major 5 (no interleaved cwd/env or cancellation test): part 2b tests.
- Nits: 1 (freshness throttle and load/record order) and 2 (inode-only identity) and 3 (silent refusal) in 2b; 4 (failed `chdir`) in 2a; 5 (leftover async callbacks) documented under Warm evaluation; 6 (weak freshness test) rewritten in 2b to check fresh, fresh again, then changed with no grace period.

Accepted:

- `PROVEN_LESSON_GATE_IDS` and `HARD_DENY_GATE_KEYS` only grow within one process. A proven check removed while a daemon runs can keep its gate until the daemon restarts. Stricter, never looser; the corpus removes a proven check mid-run with verdicts still matching.
- One shadow-agent audit event per daemon rather than per call (`AGENT_IDENTITY_WARNED`). Audit-only.
- If a client gives up on a request the daemon is already evaluating (only past 20 s), that evaluation's side effects (block counters, warn budget, a single-use approval) happen once in the daemon, which is then killed, and once more on the cold path. A daemon-side deadline would need changes inside the engine.
- Keying on the raw cwd when `CLAUDE_PROJECT_DIR` is unset (Codex, Cursor), and on every `THUMBGATE_*` value, can start more daemons than projects. The cap of 8 and the idle exit bound it; keying on the git top level would need a git call in the client.
- Parity is proven on a sequential 39-call corpus plus the concurrency, interleaving, trust, stuck, cancellation and freshness tests. A shadow mode that compares daemon and cold verdicts on real traffic needs a side-effect-free evaluation flag in the engine; it is follow-up work before the default flip.
- The client still pays Node's own start, so the daemon gets about 2.5x, not the 13x of in-process evaluation.
- The corpus contains literal force-push and skip-hooks commands because they are what the gates must block. The ship gate (`config/ship-policy.json`, which auto-merges routine PRs) flags such strings and marks the PR `needs-igor`, meaning it waits for the owner; obfuscating them was rejected.

## Files

Part 1 (merged): `scripts/gate-check-warm.js`, `scripts/gate-verdict-diff.js`, `scripts/hook-latency-bench.js`, `scripts/project-identity.js`, `tests/fixtures/gate-verdict-corpus.json`, `tests/gate-verdict-diff.test.js`, `package.json`, `.changeset/gate-verdict-diff.md`.

Part 2a (this change):

- `scripts/gate-check-warm.js`
- `scripts/gates-engine.js` (`resetReadOnlyToolCache` export only)
- `scripts/secret-scanner.js` (`resetSonarInstallCache` export only)
- `scripts/project-scope.js` (`clearMemoryCache` export only)
- `tests/gate-warm-state.test.js`
- `package.json` (adds the test to `test:gate-verdict-diff`)
- `docs/designs/2026-12-01-warm-gate-daemon.md` and `docs/designs/reviews/2026-12-01-warm-gate-daemon/*`

Part 2b (next PR):

- `bin/cli.js`
- `scripts/gate-daemon-client.js`
- `scripts/gate-daemon.js`
- `scripts/gate-verdict-diff.js`
- `scripts/hook-latency-bench.js`
- `tests/gate-daemon.test.js`
- `package.json` (`files` entries, test script)
- `.changeset/gate-check-daemon.md`
- `docs/designs/2026-12-01-warm-gate-daemon.md` and `docs/designs/reviews/2026-12-01-warm-gate-daemon/*`

## Detailed Implementation Plan

1. Part 2a. Reset exports in `project-scope`, `secret-scanner` and `gates-engine` (no behaviour change for cold processes, which never call them); `PROCESS_CACHE_RESETS` and `clearProcessCaches()` in `scripts/gate-check-warm.js`, called after the env and cwd swap; the `setImmediate` yield before `isCancelled()`; `enterCwd` that throws. Tests in `tests/gate-warm-state.test.js`: the mechanical audit with its 32 classified entries and the check that every "reset per request" entry's module is in `PROCESS_CACHE_RESETS`; an unenterable cwd rejects and leaves the process cwd unchanged.
2. Part 2b. `scripts/gate-daemon.js`, `scripts/gate-daemon-client.js` and the `bin/cli.js` fast path, as specified above. Tests in `tests/gate-daemon.test.js`: opt-in parsing and Windows off; cold-vs-daemon diff at 100% with the daemon answering every call; first call cold then a daemon starts (0700 dir, 0600 socket), second call answered by the daemon, a request from another HOME refused, stats served 1 and refused 1; context key; untrusted (0755), symlinked and unsafe-ancestor run dirs; a never-replying socket answers cold and a fresh daemon takes the name; pid-file kill; dead socket not counted and removed; queued request cancelled; six concurrent requests and twelve interleaved cwd/env requests match cold; freshness.
3. Part 2b. The bench's daemon row, `gate:diff --against=daemon`, the three runtime files in the package `files` list, package-boundary caps raised by the measured amounts, and a minor changeset.
4. After merge and release: enable `THUMBGATE_GATE_DAEMON=1` on the owner's Mac, keep `gate:diff --against=daemon` at 100%, build the shadow-comparison mode, and only then flip the default in a separate reviewed PR.

## Verification

1. Part 2a: `node --test tests/gate-verdict-diff.test.js tests/gate-warm-state.test.js` passes (7 tests) and `node scripts/gate-verdict-diff.js` reports 39/39 identical, 0 decision mismatches. The suites for the touched modules (`tests/gates-engine*.test.js`, `tests/*project-scope*.test.js`, `tests/secret-scanner.test.js`) pass unchanged. `bin/cli.js` is unchanged against `main`.
2. Part 2b: `node --test tests/gate-verdict-diff.test.js tests/gate-warm-state.test.js tests/gate-daemon.test.js` passes and `node scripts/gate-verdict-diff.js --against=daemon` reports 39/39 identical.
3. `node scripts/hook-latency-bench.js` reproduces the numbers above within noise and asserts the daemon answered every measured call.
4. Existing CLI gate-check suites (`tests/catastrophic-default-deny.test.js`, `tests/bulk-destroy-gates.test.js`, `tests/audit-decision-line.test.js`) pass unchanged, since the default path is unchanged.
