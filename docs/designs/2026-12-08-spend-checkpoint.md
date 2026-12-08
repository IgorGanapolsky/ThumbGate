# Spend checkpoint (phase 1: advisory library and CLI)

## Problem

An agent task can keep spending (API tokens, paid tools) with no human ever asked. ThumbGate's financial control plane (`scripts/financial-control-plane.js`, the module that gates each purchase with a requisition and a human approval) works per purchase. Nothing watches the cumulative spend of one task, so a task can cross a sensible budget one small, harmless-looking call at a time.

## Goals and non-goals

Goals: (1) a tested, reusable state machine that says when a task has spent enough that a human should be asked, and asks only once per budget step; (2) a stable API and exit-code contract that a later hook can adopt.

Non-goals, stated plainly: phase 1 is **advisory**. It is not a security control. Spend figures are self-reported by whoever calls `record`, the task id and threshold are chosen by the caller, and the same user account can run `resolve` or edit the state file. So phase 1 must not be wired into any hook or gate. Phase 2 (a separate design) must first bind `resolve` to the existing human-escalation approval (`requestEscalation`, verified approvals in `scripts/human-escalation.js`) and take the threshold and task id from trusted host config rather than tool input. Nothing in this change calls the module, and the file header and CLI `--help` say "advisory, not enforcement".

Known gap recorded here too: phase 1 cannot tell state-file deletion from a first run (phase 2 needs an anchored head record like the control plane's). Success metric: the unit tests below pass, and phase 2 can adopt the pure functions (`recordSpend`, `evaluate`, `wouldExceed`) and the exit codes unchanged. `resolve` and task creation will gain parameters in phase 2 (verified approval, trusted config); that is expected.

## Plan

Add `scripts/spend-checkpoint.js`. Money is integer cents; every cents and threshold value must pass `Number.isSafeInteger`, cents `>= 0`, threshold `> 0`, and `spentCents + cents` must stay a safe integer. Invalid input makes the function **throw** a `SpendCheckpointError` with a `code` (never return an allow). The CLI turns any throw into exit 4 (invalid input or unreadable state) and prints the reason. There is no silent fallback.

State per task: `{ taskId, status, spentCents, budgetCents, ceilingCents, updatedAt }`, with `status` one of `running`, `paused`, `continued`, `stopped`. `updatedAt` is informational only (ISO string from the caller's clock, never used in a decision).

- `newState(taskId, { budgetCents, ceilingCents })`: `budgetCents` is the first pause point (default 1000, USD 10). `ceilingCents` is a hard absolute limit (default 10 times the budget) that a Continue can never lift. It throws `BAD_LIMITS` unless `0 < budgetCents < ceilingCents`.
- `recordSpend(state, cents, now)`: returns a new state, never mutates. On `stopped` it throws code `TASK_STOPPED` (terminal, no reopen; the rejected spend is not recorded, so a stopped task's total can under-report). Otherwise it adds the cents (also while `paused`, because the money was already spent, and the task stays `paused`; `cents = 0` is legal and changes nothing except re-evaluating the limits). Then: if `spentCents >= ceilingCents` it sets `stopped`; else if `status` is `running` or `continued` and `spentCents >= budgetCents` it sets `paused`.
- `wouldExceed(state, estimateCents)`: a pure what-if that returns `'stop'` if the state is `stopped` or `spentCents + estimate >= ceilingCents`, else `'pause'` if the state is `paused` or `spentCents + estimate >= budgetCents`, else `'ok'`. Advisory: overshoot stays bounded to one call only if the caller obeys `evaluate` and `wouldExceed`; phase 1 cannot force that.
- `evaluate(state)`: trusts `status` (only `recordSpend` and `resolve` change it) after validating the state shape (throws on a wrong type or missing field) and returns `allow` for `running` or `continued`, `pause` for `paused`, `deny` for `stopped`.
- `resolve(state, action, extraBudgetCents)`: action is exactly `continue` or `stop`, anything else throws `BAD_ACTION`. It works only on `paused` (else throws `NOT_PAUSED`). `stop` gives `stopped`. `continue` gives `continued` and sets `budgetCents = spentCents + extraBudgetCents` (`extraBudgetCents` is required, a safe integer `> 0`; if `spentCents + extraBudgetCents >= ceilingCents` it throws `EXTRA_TOO_LARGE`, never clamps, so the stored `budgetCents` is always strictly below `ceilingCents`), so a Continue buys a bounded extension and the next pause point is one step further. A `continued` task that reaches its new `budgetCents` becomes `paused` again. Once `spentCents` reaches `ceilingCents` the task is `stopped` and nothing lifts that. "Asked once" therefore means once per budget step, never an unbounded blank cheque.

Storage: one JSON file `spend-checkpoint.json` (mode 0600) inside the directory returned by `getRuntimeDir()` in `scripts/feedback-paths.js`. That resolver is per user: `<home>/.thumbgate/runtime`, where home comes from `options.home`, `HOME` or `USERPROFILE`; it does not read `THUMBGATE_FEEDBACK_DIR`. Phase 1 is therefore explicitly single user, single machine: processes with different `HOME` values see different state, which is a stated limit. The lock path is `<dir>/spend-checkpoint.json.lock`. `.thumbgate/*` is already uncommittable per CLAUDE.md. It holds `{ schemaVersion: 1, tasks: { ... } }` and is loaded into a null-prototype object. Task ids must match `^[A-Za-z0-9._:-]{1,64}$` and must not be `__proto__`, `constructor` or `prototype`. Every read-modify-write runs inside `withFileLedgerLock` (`scripts/file-ledger-lock.js`, the cross-process lock the control plane uses). That lock does not wait: a live holder makes it throw `THUMBGATE_LEDGER_BUSY` at once, so `withStore` retries up to 20 times with 50 ms sleeps and then throws (exit 4; the spend is not recorded and the caller must retry). Writes go to a unique temp file `<pid>.<random>.tmp` in the same directory as the target, are fsynced, renamed, and the directory is fsynced. A missing file means a first run with no tasks. An unreadable or schema-invalid file throws (exit 4). Phase 1 cannot tell deletion from a first run; the non-goals section records that as a known gap for phase 2 (an anchored head record like the control plane's).

CLI: `node scripts/spend-checkpoint.js <record|status|resolve|--help>`.
- `record --task <id> --cents <n> [--budget-cents <n>] [--ceiling-cents <n>]` creates the task if unknown (budget and ceiling flags apply only at creation; env `THUMBGATE_SPEND_CHECKPOINT_CENTS` supplies the default budget and must also be a positive safe integer).
- `status --task <id>` prints the state and exits with the decision code below (unknown task: 4).
- `resolve --task <id> --action continue --extra-cents <n>` or `--action stop`; it prints the new state and exits with the decision code of the new state (`continue` gives 0, `stop` gives 3).
- Exit codes (every non-allow code is non-zero and distinct; a later hook adapter must translate them, since Claude Code hooks treat only exit 2 as blocking): 0 allow, 2 pause (human needed), 3 deny (stopped), 4 invalid input, bad state, lock busy or unknown task, 5 resolve refused.
- Error-code to exit mapping: `TASK_STOPPED` gives 3 (a deny, not a fault); `NOT_PAUSED`, `BAD_ACTION`, `EXTRA_TOO_LARGE` and a missing or invalid `--extra-cents` give 5; every other `SpendCheckpointError` and every I/O or parse error gives 4. `record` that lands in `paused` gives 2, in `stopped` gives 3.

## Contracts pinned for implementation

- Sync API: everything is synchronous. `withStore` sleeps between lock retries with `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)`. `withStore` returns `fn`'s value, and `main(argv, io)` returns the exit code as a number; neither returns a Promise. `io` is `{ stdout, stderr }`, each an object with `write(string)` (defaults to `process.stdout` and `process.stderr`). Detailed Plan steps use these exact signatures: `withStore(options, fn)` and `main(argv, io)`.
- Unsafe sums: an unsafe `spentCents + cents` in `recordSpend` throws `BAD_CENTS` (exit 4); an unsafe `spentCents + extra` in `resolve` throws `EXTRA_TOO_LARGE` (exit 5). Library `resolve(state, 'stop', extra)` with `extra` defined throws `BAD_EXTRA`, a missing or unknown `--action` throws `BAD_ACTION`, and `resolve` checks in this order: unknown task (4), action (5), extra (5), status (5). "Retries up to 20 times" means 21 attempts in total (the first plus 20 retries). `THUMBGATE_SPEND_CHECKPOINT_CENTS` must also match `/^\d+$/`. A flag without a value, a flag outside the subcommand's allowed set (`record`: task, cents, budget-cents, ceiling-cents; `status`: task; `resolve`: task, action, extra-cents), and `--help` anywhere but as the only argument all give exit 4. The concurrency test uses 4 parallel chains of 5 sequential asynchronous `spawn` calls (never `spawnSync`) on one shared task id.
- Unknown task: `status` and `resolve` on a task id that is not in the store throw `UNKNOWN_TASK` (exit 4; added to the code list below).
- Output on non-allow outcomes: stdout gets the JSON line only when a state exists after the call. `record` landing in `paused` (exit 2) or `stopped` by crossing the ceiling (exit 3), `status`, and a successful `resolve` print the JSON line with the matching `decision`. Throws print nothing on stdout and `error: <CODE>: <message>` on stderr: this covers `record` on an already stopped task (`TASK_STOPPED`, exit 3) and every refused `resolve` (exit 5).
- Flag grammar: `--key value` only (`--key=value` is an unknown flag); numbers must match `/^\d+$/` and then pass the safe-integer check (so `1e3`, `0x10`, ` 5`, `-0` and `5.0` give exit 4 or 5 per the mapping); an unknown flag, a duplicated flag, no subcommand, or an unknown subcommand gives exit 4 and the usage text on stderr; `--help` is the only way to print usage with exit 0. `resolve --action stop` with `--extra-cents` present is an error (`BAD_EXTRA`); `resolve --action continue` requires it. `--budget-cents` wins over the env var; an empty env var counts as unset.
- Locking: `record` and `resolve` take the lock; `status` does not (read-only, and writes are atomic renames). `loadStore` also requires the map key to equal each task's `taskId` (else `STORE_INVALID`).
- Error codes (the full set, all on `SpendCheckpointError.code`): `BAD_CENTS`, `BAD_TASK_ID`, `BAD_STATE` (shape or schemaVersion), `BAD_LIMITS`, `BAD_ACTION`, `BAD_EXTRA`, `EXTRA_TOO_LARGE`, `NOT_PAUSED`, `TASK_STOPPED`, `UNKNOWN_TASK`, `STORE_INVALID` (unreadable file, non-JSON, wrong `schemaVersion`, `tasks` not an object, or a task failing the shape check), `LOCK_BUSY` (the module wraps the lock's `THUMBGATE_LEDGER_BUSY` error). Exit mapping: `TASK_STOPPED` gives 3; `BAD_ACTION`, `BAD_EXTRA`, `EXTRA_TOO_LARGE`, `NOT_PAUSED` give 5; every other code and every non-SpendCheckpointError gives 4 (`UNKNOWN_TASK` therefore gives 4). A missing `--task`, missing or invalid `--cents`, malformed `--budget-cents` or `--ceiling-cents`, and an unknown subcommand all give 4.
- Time: `now` is a `Date` everywhere; `newState(taskId, limits, now)` and `recordSpend(state, cents, now)` and `resolve(state, action, extra, now)` store `now.toISOString()` as `updatedAt`. A non-Date `now` throws `BAD_STATE`. The CLI passes `new Date()`.
- State shape check (used by `evaluate`, `recordSpend`, `resolve`, `wouldExceed` and when loading the file): `taskId` matches the id rule, `status` is one of the four, `spentCents`, `budgetCents` and `ceilingCents` are safe integers with `spentCents >= 0` and `0 < budgetCents < ceilingCents`, `updatedAt` is a string.
- `newState` defaults: `status: 'running'`, `spentCents: 0`, `budgetCents` from the argument, else the env var `THUMBGATE_SPEND_CHECKPOINT_CENTS` (read in `newState` itself so the library and CLI agree; must be a positive safe integer or `BAD_LIMITS`), else 1000; `ceilingCents` defaults to `budgetCents * 10` and must be a safe integer or `BAD_LIMITS`. `wouldExceed` applies the same cents rule to its estimate (`BAD_CENTS`).
- Storage API: `loadStore(options)` returns `{ schemaVersion: 1, tasks }` with `tasks` a null-prototype object (empty if the file is missing). `saveStore(store, options)` writes it atomically (temp file 0600 in the same directory, fsync, rename, directory fsync; the directory is created `recursive: true`). `withStore(options, fn)` takes the lock (with the retry), loads, calls `fn(store)` which mutates `store` in place and may return a value, then saves and returns `fn`'s value; if `fn` throws, nothing is saved. `options` is `{ home }` and is passed straight to `getRuntimeDir(options)`; without it the environment decides.
- CLI I/O: stdout gets exactly one JSON line `{ "decision": ..., "taskId": ..., "status": ..., "spentCents": ..., "budgetCents": ..., "ceilingCents": ... }`; errors go to stderr as `error: <CODE>: <message>`. `--help` prints usage to stdout and exits 0. `main(argv, io)` returns the exit code (it never calls `process.exit`; only the direct-run wrapper does). `record` on an existing task ignores `--budget-cents` and `--ceiling-cents` silently. The tests run the CLI as child processes with `process.execPath`.
- Test wiring: `package.json`'s `test:ops` script lists every test file explicitly, in both of its `node --test` invocations (it already contains `tests/financial-control-plane.test.js`); append `tests/spend-checkpoint.test.js` to the end of both lists rather than adding a new script, and change no other entry (the two lists already differ in their final entries, and stay that way). `package.json` is in Files. A `.changeset/spend-checkpoint-advisory.md` is added with the body `---\n'thumbgate': patch\n---\nAdvisory spend-checkpoint library and CLI, not wired into any gate.` There is no lint script in the repo, so the verification step runs the new test and `npm run test:orphans` instead.
- Test mechanics: concurrency test spawns 4 child processes, each recording 5 times of 1 cent, and expects `spentCents` 20. The lock-held test pre-creates the lock directory `<dir>/spend-checkpoint.json.lock/` containing `owner.json` with `{ pid: process.pid, acquiredAt: new Date().toISOString() }` (no nonce needed; a live pid and a fresh timestamp keep it inside the helper's 30 s stale window, and the 20 retries take about 1 s, so the test is deterministic) and expects exit 4 with `LOCK_BUSY`. Corruption cases: non-JSON bytes, and valid JSON with `schemaVersion: 2`. The source scan reads every `.js` file under `scripts/`, `hooks/` and `src/` (skipping missing directories and `scripts/spend-checkpoint.js` itself) and fails on any `require(` that names `spend-checkpoint`. CLI tests set `HOME` and `USERPROFILE` to a directory made with `fs.mkdtempSync` and removed in an `after` hook, and clear `THUMBGATE_SPEND_CHECKPOINT_CENTS` in the child environment. Add a test with `extra == ceiling - spent` expecting `EXTRA_TOO_LARGE`, and one with `extra == ceiling - spent - 1` succeeding.

## Alternatives

1. Extend the financial control plane. Rejected for phase 1: a 2,300-line protected gate path whose model is per purchase, not per task. Phase 2 reuses its approval and anchoring pieces instead.
2. A hard cap only, no Continue. Rejected: stopping every long legitimate task is the failure users hate. The ceiling above keeps a hard cap while a Continue stays possible below it.
3. An unbounded Continue (ask once, never again). Rejected after review: one click would permit unlimited spend.
4. Ask on every call above the threshold. Rejected: it trains people to click through.
5. Build the pause on `human-escalation` and an append-only anchored ledger now. Deferred to phase 2: it is the right trust model but turns a small library into a gate change.
6. Wire straight into PreToolUse. Deferred: gate logic, needs its own review.

## Risks and mitigations

- Self-reported spend, caller-chosen task id, caller-chosen threshold, agent-runnable `resolve`: accepted because phase 1 is advisory and unwired (see Goals and non-goals). Mitigation in phase 2: trusted host config plus verified human approval.
- Concurrent writers: mitigated with the existing lock plus atomic rename. A held lock that cannot be acquired makes the CLI exit 4, never allow.
- State deletion resets a task: known gap, recorded above.
- Prototype pollution through task ids: charset check, reserved-name check, null-prototype store, covered by a test.

## Files

- `scripts/spend-checkpoint.js` (new)
- `tests/spend-checkpoint.test.js` (new)
- `package.json` (append the new test file to both `test:ops` lists)
- `.changeset/spend-checkpoint-advisory.md` (new)
- `docs/designs/2026-12-08-spend-checkpoint.md` (this doc)

## Detailed Implementation Plan

1. Write `scripts/spend-checkpoint.js` (exact signatures as in "Contracts pinned for implementation": `withStore(options, fn)`, `main(argv, io)` where `argv` is `process.argv.slice(2)`) exporting `SpendCheckpointError`, `newState`, `recordSpend`, `wouldExceed`, `evaluate`, `resolve`, `loadStore`, `saveStore`, `withStore` and `main(argv)`; `main` runs only when the file is executed directly. The header comment says "advisory, not enforcement; single machine".
2. `withStore(options, fn)` takes the lock, loads, calls `fn`, saves, releases; the CLI uses it for `record` and `resolve`.
3. Tests with `node:test` in `tests/spend-checkpoint.test.js`, using a temp directory as `HOME` so the state file lands in a throwaway runtime dir: below budget stays `running` and `evaluate` is allow; exactly at budget becomes `paused`; spend on a paused task still accumulates and stays paused; `continue` with an extra budget returns to `continued`, spends within the new budget allow, reaching the new budget pauses again; reaching the ceiling stops and `continue` cannot lift it; `stop` then `recordSpend` throws `TASK_STOPPED` and the CLI exits 3 on a stopped task's next record; `wouldExceed` returns ok, pause and stop at the right edges; invalid cents (negative, NaN, float, string, `1e300`, unsafe sum) and invalid or zero threshold or ceiling throw; unknown action and `resolve` on a non-paused task throw; `recordSpend` does not mutate its input; `__proto__` and `constructor` task ids are rejected; save and load round-trip; a corrupt file makes the CLI exit 4; two child processes recording concurrently lose no update thanks to the retry (a lock held past 20 retries exits 4); `BAD_LIMITS` (budget not below ceiling), `extra <= 0` and `EXTRA_TOO_LARGE` throw; `wouldExceed` on paused and stopped states; an invalid `THUMBGATE_SPEND_CHECKPOINT_CENTS` exits 4; a source scan asserting no other file under `scripts/`, `hooks/` or `src/` requires `spend-checkpoint` (it stays unwired); CLI exit codes 0, 2, 3, 4, 5 for `record`, `status` and `resolve`.
4. Phase 1 adds no pruning of terminal tasks (the file grows by one entry per task id); a pruning policy is deferred to phase 2.
5. Run `node --test tests/spend-checkpoint.test.js` and `npm run test:orphans`.

## Accepted trade-offs

Phase 1 can be bypassed by its own caller and cannot detect state-file deletion. That is accepted because it is documented as advisory, nothing calls it, and wiring it as a gate is blocked on the phase 2 trust model. Cents are self-reported: ThumbGate cannot measure a provider's bill.

<!-- design-review
verdict: GO
doc_sha256: b34e9ef12108e2f8a579a98a591d88fbf3485056d280e02bc49a0c166eaf4cec
author_run: session_01XTbxEYq287Soq9ywyVrpjQ
stamped_at: 2026-12-08T15:42:23Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-08-spend-checkpoint/comprehension.md
report_sha256 comprehension: 4cfb554331f0761376f3577bc6bbb1fe85e1734d97380e1db9560342c80b74ab
review adversarial: docs/designs/reviews/2026-12-08-spend-checkpoint/adversarial.md
report_sha256 adversarial: ac2e88119aa8ed6f7014758527c781c01db02850710489937b0382a6754d9605
review readiness: docs/designs/reviews/2026-12-08-spend-checkpoint/readiness.md
report_sha256 readiness: de9c7c92630611a097a874d817da574050c2141ddb16df1c1377133218a41a1f
-->
