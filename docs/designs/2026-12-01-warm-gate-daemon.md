# Warm gate-check daemon and cold-vs-warm verdict diff

Status: revision 3, after comprehension round 1 (GO), adversarial round 1 (NO-GO, 1 Blocker, resolved) and adversarial round 2 (GO, 5 Majors, all on the daemon; see Delivery in two parts). Part 1 ships in PR #5498; part 2 follows in its own PR. Author: Claude, the "Elephant" (the session with full project context that wrote the design). Reviewers are "Goldfish": fresh subagents with no conversation history (Google's Elephant-Goldfish Model, see `docs/designs/2026-12-01-design-review-gate.md`). Date: 1 Dec 2026.
Brief: [concepts_brief.md](reviews/2026-12-01-warm-gate-daemon/concepts_brief.md). Owner: Igor Ganapolsky (GitHub `IgorGanapolsky`).

Note on order: the first version of the code in PR #5498 was written before the design-review gate landed on `main` the same day. Revision 1 of this doc described that code; the review findings were then fixed in code before merge, and this revision describes the code as it will merge.

## Overview

Every Claude Code PreToolUse hook runs `thumbgate gate-check` (`bin/cli.js`) as a new Node process, which decides whether the agent's tool call is allowed. This design adds (1) a harness that replays a fixed corpus of tool calls through a cold process per call and through a warm path and requires the same verdicts, (2) an opt-in daemon (`THUMBGATE_GATE_DAEMON=1`) that keeps the gate engine loaded and answers hooks over a Unix socket, falling back to today's cold path on any failure, and (3) a latency bench. No gate rule changes, and no line of `scripts/gates-engine.js` or `scripts/gate-check-core.js` changes.

## Delivery in two parts

The repository caps a PR at 1,000 changed lines (`scripts/pr-size-check.js`), and the full change is about 1,500. It ships as two PRs:

- **Part 1 (PR #5498, this change): measurement and verification only.** `scripts/gate-verdict-diff.js` (cold vs warm), `scripts/gate-check-warm.js`, the `clearLocalProjectCache` export in `scripts/project-identity.js`, `scripts/hook-latency-bench.js` (floor, cold and warm rows), the corpus and `tests/gate-verdict-diff.test.js`. No hook path changes: `bin/cli.js` is untouched and none of the new scripts ship in the npm package, so no user's tool call is evaluated differently.
- **Part 2 (next PR): the opt-in daemon.** `scripts/gate-daemon.js`, `scripts/gate-daemon-client.js`, the `bin/cli.js` fast path, `gate:diff --against=daemon`, the bench's daemon row and `tests/gate-daemon.test.js`, as specified below. It must first resolve adversarial round 2 Majors 1 to 5 (listed under Accepted trade-offs as open for part 2), revise this doc, and pass a fresh comprehension, adversarial and readiness round before it can merge.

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

`scripts/gate-check-warm.js` exports `evaluateInContext({input, env, cwd}, afterEvaluate, isCancelled)`. Requests are serialized through one promise queue because env and cwd are process-global. When a request reaches the front of the queue: if `isCancelled()` is true it returns null and runs nothing; otherwise it replaces `process.env` with the caller's env (deleting keys the caller lacks), changes to the caller's cwd, clears the per-process caches listed under Module state, calls `evaluateGateCheck` from `scripts/gate-check-core.js`, runs `afterEvaluate` (bookkeeping) in that same context, and restores the daemon's own env and cwd in a `finally`.

### Module state

A cold process starts with empty module state; the daemon does not. Audit of module-level state reached from `scripts/gate-check-core.js`, and how each is handled:

- State dir and other paths fixed at load (`gates-engine.js`): keyed. The daemon only serves requests whose path-deciding env maps to its own socket (context key below).
- Git root, project identity and executable-hash caches in the hook path: keyed by file stamps. Exception: `resolveLocalProject`'s in-memory cache in `scripts/project-identity.js` is keyed only by the repository's own git config, while a new process re-checks global git config and `GIT_CONFIG_*` through the disk cache's stamp. `scripts/gate-check-warm.js` clears it before every request (new export `clearLocalProjectCache`), so the daemon goes through the same disk-cache check a cold process does.
- Loaded source and config files (`readOnlyToolCache` from `config/mcp-allowlists.json`, gate configs, every required module): covered by the code freshness check below.
- `PROVEN_LESSON_GATE_IDS`: only grows. Stricter, see Accepted trade-offs.
- `AGENT_IDENTITY_WARNED` (`gates-engine.js`): one shadow-agent audit event per daemon instead of per call. Audit-only.

### Daemon and client

- **Entry.** `bin/cli.js`: before loading anything else, if `argv[2] === 'gate-check'` and `daemonEnabled()` (env `THUMBGATE_GATE_DAEMON` is `1`, `true`, `on` or `yes`, case-insensitive, and the platform is not Windows), hand off to `scripts/gate-daemon-client.js` and return.
- **Socket name.** `<runDir>/gate-<codeStamp>-<contextKey>.sock`. `runDir` is `THUMBGATE_RUN_DIR` or `~/.thumbgate/run`. `codeStamp` hashes the package root and the size and mtime of `package.json`, `bin/cli.js`, `scripts/gate-check-core.js`, `scripts/gates-engine.js`, `scripts/gate-check-warm.js`, `scripts/gate-daemon.js` and `config/gates/default.json`. `contextKey` hashes HOME, USERPROFILE, CODEX_SANDBOX, TMPDIR, TMP, TEMP, XDG_STATE_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, CLAUDE_PROJECT_DIR (or the cwd when unset), and every `THUMBGATE_*` variable.
- **Trust (client side).** The client sends the hook input and its full environment and prints the reply as the verdict, so before connecting it checks with `lstat` that the run dir is a real directory (not a symlink), owned by the current uid, with no group or other permission bits, and that the socket is a socket owned by the current uid. If the run dir is missing it creates it 0700. If any check fails it answers cold and starts nothing. `stopDaemon` (tests, bench) applies the same check before signalling the pid a socket reports.
- **Client flow.** Read the hook input from stdin, send one NDJSON line `{input, env, cwd, clientMs}`, wait up to 4.5 s (longer than the engine's slowest internal wait, the 3 s metric-gate timeout; `THUMBGATE_GATE_DAEMON_TIMEOUT_MS` overrides it for tests). On `{output}`: print it. On anything else (no socket, untrusted, refused connection, `{error}` reply, timeout): run the auto-update check, evaluate cold in this process, print, record timing, and only then start a daemon (so its module loading does not slow this answer). Worst case for one call: 4.5 s plus the cold path.
- **Stuck daemon.** If the request was sent and no reply came in time, the client removes the socket name (only if it still has the inode it connected to). New calls then start a fresh daemon; the stuck one, unreachable, exits on its idle timer.
- **Start.** The client spawns `scripts/gate-daemon.js --socket=<path>` detached, with the caller's env, stderr appended to `<runDir>/daemon.log` (0600) so warnings a cold process would print are kept, and process title `thumbgate-gate-daemon`. It does not spawn when 8 or more daemon sockets already exist in the run dir (measured RSS: about 68 MB per daemon).
- **Daemon.** Creates the run dir 0700, refuses one that is a symlink, not a directory or owned by another user, listens and sets the socket 0600. Per request, in order:
  1. `{"op":"stats"}` returns served, errors, refused, cancelled, start time and pid.
  2. Code freshness: at most once a second it stats every file in `require.cache` and every JSON file in the package's `config/` and `config/gates/`, against the size and mtime recorded when each was first seen (recorded right after the request that loaded it). On any change it gives up its socket name, replies `{error: "stale code"}` and exits; the client answers cold and starts a new daemon that loads the current files.
  3. Context: it recomputes the socket path from the request's env and cwd. A client always picks the socket from its own context, so a mismatch means a hand-written or misrouted request; the daemon replies `{error: "context mismatch"}` and counts it.
  4. Evaluate with `evaluateInContext`, passing `isCancelled` = "the client's connection has closed", so a request the client gave up on while queued is dropped (`{error: "cancelled"}`). Bookkeeping (timing, auto-update check) runs in the request's context.
- **Exit.** After 10 idle minutes (`THUMBGATE_GATE_DAEMON_IDLE_MS`), on SIGTERM/SIGINT, or on stale code. It removes its socket name only if the name still points at its own socket (inode recorded at listen), so it never removes a newer daemon's socket. A stale socket file nobody answers on is removed at start; a live one makes the new daemon exit.
- **Kill switch and diagnosis.** Unset `THUMBGATE_GATE_DAEMON` (next call is cold); `pkill -f thumbgate-gate-daemon` stops all daemons; `<runDir>/daemon.log` holds their stderr; `npm run gate:diff -- --against=daemon` re-checks parity.

### Bench

`scripts/hook-latency-bench.js` (`npm run bench:hooks`) reports first-call, p50 and p95 for the Node floor, cold `gate-check`, warm in-process evaluation (after one discarded warm-up) and the daemon through the real CLI. It fails if any spawned child errors or exits non-zero, if the daemon does not start, or if the daemon did not answer every measured call (so cold fallbacks are never reported as daemon numbers).

## Risks and Mitigations

| Risk | Mitigation | Test |
| --- | --- | --- |
| Another local user plants a socket or symlink in a shared run dir and forges verdicts or collects the hook's environment | Client `lstat` checks on run dir and socket (owner, mode, not a symlink); daemon refuses a symlinked or foreign dir; default run dir is under HOME | `tests/gate-daemon.test.js`: open (0755) run dir answers cold and starts nothing; symlinked run dir refused |
| Stale code: a source or config file changes while a daemon runs | Per-request freshness check over every loaded file and config JSON; code stamp in the socket name for the main files | `tests/gate-daemon.test.js`: changed loaded module detected |
| Wrong state dir or project: a request from another context | Context key in the socket name; daemon refuses mismatches | fallback test: request from another HOME refused |
| Env or cwd leaking between requests | One-at-a-time queue, full env replacement, restore in `finally` | concurrent test: 6 parallel requests match cold decisions; corpus diff 39/39 |
| Stuck or slow daemon | 4.5 s timeout, then quarantine of its socket name and cold answer | stuck-socket test: a server that never replies; call answers cold, a fresh daemon takes the name |
| Double side effects when a client gives up mid-evaluation | Queued requests on a closed connection are dropped; a stuck daemon is quarantined so it cannot repeat | Accepted trade-off for an evaluation already running |
| Too many daemons | At most 8 sockets per run dir; 10-minute idle exit; ~68 MB each | Accepted trade-off on keying, see below |
| Secrets in the daemon's long-lived env | Same uid only (0700 dir, 0600 socket, client checks); env is replaced per request and restored | Non-goal: same-user processes |

## Alternatives Considered

1. **Rust (or another compiled) port of the gate engine.** Saves at most the ~9 ms of logic per call. Rejected on the measurements.
2. **Lean entry point that skips `bin/cli.js`.** Measured 5 to 10 ms saved. Rejected: small gain, a second entry point to keep in sync.
3. **Node snapshot or bundling.** Still pays process start and JIT on every call. Not pursued now; could stack with the daemon.
4. **A client that does not start Node** (a small compiled binary, or `nc`/`socat`). Would cut most of the remaining ~55 ms. Rejected for now: a native binary per platform in an npm package, and shell tools are not on every machine. Revisit after the default flip.
5. **launchd or systemd socket activation.** The OS would own the socket and its permissions. Rejected for now: per-OS setup in `thumbgate init`, and it does not help Linux containers without systemd. The client-side trust check gives the same guarantee for the default run dir.
6. **One daemon per user serving every project, re-reading state paths per request.** Needs a change to how `scripts/gates-engine.js` computes its state directory. Rejected because it edits gate logic; the context-keyed socket gets the same safety without touching it.
7. **Default-on now.** Rejected: staged rollout is the lesson being applied.

## Accepted trade-offs

Open for part 2 (from adversarial round 2; none applies to part 1, which ships no daemon and changes no hook path). Part 2 may not merge until each is fixed or re-reviewed as accepted:

- Round 2 Major 1: the client's trust check covers the run dir and socket but not their parent directories; a `THUMBGATE_RUN_DIR` under a shared, non-sticky parent can be swapped between check and connect. Planned: walk every ancestor (owned by root or the user, not group/other-writable unless sticky), refuse otherwise, and test it.
- Round 2 Major 2: several engine waits are synchronous and exceed 4.5 s (`gh pr view` 5 s, the cloud CLI check 8 s per call, Sonar 5 + 10 s, an un-timed `git rev-parse`), so a burst behind one slow call can time out and be evaluated twice; queued-request cancellation rarely triggers. Planned: list the waits, set the client timeout above the true maximum or tell busy from dead, re-check cancellation after `setImmediate`, and test cancellation.
- Round 2 Major 3: a CPU-bound daemon never reaches its idle timer, and the cap counts socket files rather than live daemons (dead sockets after a reboot can disable the daemon). Planned: record the pid, kill a quarantined daemon after a uid check, count by probing and remove dead sockets.
- Round 2 Major 4: unlisted module state: `cachedSonarInstalled` (`scripts/secret-scanner.js`, can be looser when Sonar is removed or `PATH` differs), `readOnlyToolCache` when `THUMBGATE_MCP_POLICY_PATH` points outside the package, `project-scope`'s `CWD_CACHE`, `warnedInvalidGatePatterns`, the legacy-gate notice. Planned: clear or key each per request and derive the audit mechanically in a test. The part 1 warm path is used only by the diff harness, never by a hook.
- Round 2 Major 5: no test interleaves different cwd and unkeyed env (`GIT_DIR`, `GIT_CONFIG_*`, `PATH`) against one daemon, and none covers cancellation. Planned for part 2's test file.
- Round 2 Nits 1 to 6 (freshness throttle and load/record order, inode-only comparison, silent run-dir refusal, failed `chdir`, leftover async callbacks under the next request's context, a low-value freshness test) are folded into part 2.

Already accepted:

- `PROVEN_LESSON_GATE_IDS` only grows within one process. A proven check removed while a daemon runs can keep its gate until the daemon restarts. Stricter, never looser; the corpus removes a proven check mid-run with verdicts still matching.
- One shadow-agent audit event per daemon rather than per call (`AGENT_IDENTITY_WARNED`). Audit-only.
- If a client gives up on a request the daemon is already evaluating, that evaluation's side effects (block counters, warn budget, a single-use approval) happen once in the daemon and once more on the cold path. The 4.5 s timeout sits above the engine's own 3 s wait to make this rare, and quarantine stops it repeating. A daemon-side deadline would need changes inside the engine.
- Keying on the raw cwd when `CLAUDE_PROJECT_DIR` is unset (Codex, Cursor), and on every `THUMBGATE_*` value, can start more daemons than projects. The cap of 8 and the idle exit bound it; keying on the git top level would need a git call in the client.
- Parity is proven on a sequential 39-call corpus plus the concurrency, trust, stuck and freshness tests. A shadow mode that compares daemon and cold verdicts on real traffic needs a side-effect-free evaluation flag in the engine; it is follow-up work before the default flip.
- The client still pays Node's own start, so the daemon gets about 2.5x, not the 13x of in-process evaluation.
- The corpus contains literal force-push and skip-hooks commands because they are what the gates must block. The ship gate (`config/ship-policy.json`, which auto-merges routine PRs) flags such strings and marks the PR `needs-igor`, meaning it waits for the owner; obfuscating them was rejected.

## Files

Part 1 (this change):

- `scripts/gate-check-warm.js`
- `scripts/gate-verdict-diff.js`
- `scripts/hook-latency-bench.js`
- `scripts/project-identity.js`
- `tests/fixtures/gate-verdict-corpus.json`
- `tests/gate-verdict-diff.test.js`
- `package.json`
- `.changeset/gate-verdict-diff.md`
- `docs/designs/2026-12-01-warm-gate-daemon.md` and `docs/designs/reviews/2026-12-01-warm-gate-daemon/*`

Part 2 (next PR):

- `bin/cli.js`
- `scripts/gate-check-warm.js`
- `scripts/gate-daemon-client.js`
- `scripts/gate-daemon.js`
- `scripts/gate-verdict-diff.js`
- `scripts/hook-latency-bench.js`
- `scripts/project-identity.js`
- `tests/fixtures/gate-verdict-corpus.json`
- `tests/gate-verdict-diff.test.js`
- `tests/gate-daemon.test.js`
- `tests/package-boundary.test.js`
- `package.json`
- `.changeset/gate-verdict-diff.md`
- `.changeset/gate-check-daemon.md`
- `docs/designs/2026-12-01-warm-gate-daemon.md` and `docs/designs/reviews/2026-12-01-warm-gate-daemon/*`

## Detailed Implementation Plan

1. `scripts/gate-check-warm.js` (env/cwd swap, serialization, cancellation, per-request cache clear) and `scripts/project-identity.js` (`clearLocalProjectCache` export, no behaviour change for cold processes). `scripts/gate-verdict-diff.js` with the corpus. Test: `tests/gate-verdict-diff.test.js` requires 100% cold-vs-warm match, both deny and allow present, a learned check's deny/allow/allow sequence, no text in fingerprints, and path normalization for both spellings.
2. `scripts/gate-daemon.js`, `scripts/gate-daemon-client.js` and the `bin/cli.js` fast path, as specified above. Tests in `tests/gate-daemon.test.js`: opt-in parsing and Windows off; cold-vs-daemon diff at 100% with the daemon answering every call; first call cold then a daemon starts (0700 dir, 0600 socket), second call answered by the daemon, a request from another HOME refused, stats served 1 and refused 1; context key follows HOME, XDG, project, `THUMBGATE_*` and cwd; untrusted (0755) and symlinked run dirs answer cold and start nothing; a never-replying socket is quarantined and the call answers cold; six concurrent requests match cold decisions; a changed loaded module is detected.
3. `scripts/hook-latency-bench.js`, the `bench:hooks`, `gate:diff` and `test:gate-verdict-diff` scripts, the last added to `npm test`, and the three runtime files added to the package `files` list. Package-boundary caps raised by the measured amounts.
4. Changesets: patch for the diff harness, minor for the opt-in daemon.
5. After merge and release: enable `THUMBGATE_GATE_DAEMON=1` on the owner's Mac, keep `gate:diff --against=daemon` at 100%, build the shadow-comparison mode, and only then flip the default in a separate reviewed PR.

## Verification

1. Part 1: `node --test tests/gate-verdict-diff.test.js` passes (5 tests) and `node scripts/gate-verdict-diff.js` reports 39/39 identical, 0 decision mismatches. `bin/cli.js` is unchanged against `main`.
2. Part 2: `node --test tests/gate-verdict-diff.test.js tests/gate-daemon.test.js` passes and `node scripts/gate-verdict-diff.js --against=daemon` reports 39/39 identical.
3. `node scripts/hook-latency-bench.js` reproduces the numbers above within noise and asserts the daemon answered every measured call.
4. Existing CLI gate-check suites (`tests/catastrophic-default-deny.test.js`, `tests/bulk-destroy-gates.test.js`, `tests/audit-decision-line.test.js`) pass unchanged, since the default path is unchanged.

<!-- design-review
verdict: GO
doc_sha256: a0bc842fa1c3d0968ccc048bcbc44d757cb4e4ffef30f694d0047f99c5771d90
author_run: session_01XTbxEWPokzz7fYpciLPqCS
stamped_at: 2026-12-01T19:50:10Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-01-warm-gate-daemon/comprehension.md
report_sha256 comprehension: bdbd6f18a00b940756537ba4e9ab55a39fd56e731f747b5eb5a6db3a0bbfd58b
review adversarial: docs/designs/reviews/2026-12-01-warm-gate-daemon/adversarial.md
report_sha256 adversarial: e8256d0c6e48381fdff642107845f21bb5def34c4fb8134e948b2a40b73e92b7
review readiness: docs/designs/reviews/2026-12-01-warm-gate-daemon/readiness.md
report_sha256 readiness: 80b84ac1c376855d4334bec77a9d2077b2ca55fee912b250f05aa612ad52b1b3
-->
