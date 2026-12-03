# Cursor shell gate time budget and safe runtime updates (`cursor-gate-budget`)

Status: draft 2, 3 Dec 2026. Area: gate logic (`scripts/cursor-shell-gate.js`, `scripts/gates-engine.js`).

## Problem

On 3 Dec 2026 ThumbGate 1.76.0 was installed on the owner's Mac by the runtime auto-update
(`scripts/runtime-auto-update.js`). For a while after that, every shell command a Cursor agent tried was blocked:
the Cursor `beforeShellExecution` hook (`thumbgate-hook cursor-gate`) ran past Cursor's 10-second hook timeout, and
the hook entry in `~/.cursor/hooks.json` sets `failClosed: true`, so Cursor treats a timeout as a deny. Agents in
Cursor could not run any shell command at all, including harmless ones.

What we know (checked on the Mac between 11:30 and 11:45 AM Eastern, after the window had passed):

- The hook is wired with `timeout: 10` and `failClosed: true`.
- `~/.thumbgate/config.json` has `apiUrl: http://localhost:3000` and nothing listens there. The gate path does not
  call `apiUrl` (checked in this repo: no reference in `scripts/gates-engine.js`, `scripts/cursor-shell-gate.js` or
  the lesson retrieval modules), so this is not a cause.
- By 11:45 the native modules in the runtime (`better-sqlite3`, `onnxruntime-node`) loaded and `cursor-gate`
  answered `allow` in 0.6 to 0.7 s. Nobody rebuilt anything by hand; what changed between the outage and 11:45 is
  unknown (a later update check, or a slow first run that finished warming caches, are both possible).

Background: the runtime auto-update. ThumbGate's hooks do not run the global npm package directly. They run a
small launcher script (the "shim", `~/.thumbgate/bin/thumbgate-hook`) that starts the copy installed under
`~/.thumbgate/runtime` (the "runtime"). Once a day the shim starts `runtime-auto-update.js --check-latest`. When npm
has a newer version, `refreshRuntime` installs it into a staging folder next to the runtime (`<runtime>.next-<id>`),
runs `defaultSelfTest` against it, and only if that passes renames the old runtime to `<runtime>.prev` and the
staging folder into its place (the "swap"). If the swapped-in copy then fails the same self-test, the old one is
put back.

The most likely cause, not reproduced live: `defaultInstall()` retries a failed `npm install` with
`--ignore-scripts` (npm 12 refuses unapproved install scripts with EALLOWSCRIPTS). That skips the
`better-sqlite3` build (`prebuild-install || node-gyp rebuild`), so the runtime has the package without its binary.
`onnxruntime-node` 1.30 ships its CPU binaries inside the npm package, so it loads without scripts.
The self-test that guards the swap (`defaultSelfTest`) only runs `version` and `gate-check` with a Claude `Read`
payload. That path never loads the native modules, so a runtime with an unbuilt `better-sqlite3` passes and is
swapped in. The Cursor path runs the gates engine on a shell command, which reaches lesson retrieval (looking up
lessons learned from earlier thumbs-down feedback) and the lesson database (SQLite through `better-sqlite3`).

If this hypothesis is wrong, the design still holds: the time budget and fail-open do not depend on the cause, and
the new `cursor-gate` self-test refuses any runtime whose Cursor check is slow or fails, not only one with an
unbuilt module.

Two separate defects follow, whatever the exact trigger was:

1. The Cursor shell gate has no time budget of its own. Anything slow or stuck in the engine runs into Cursor's
   10 seconds, and `failClosed: true` turns that into "every command is blocked".
2. The gate treats "a module could not load" the same as "this command is dangerous": both deny. A broken install
   should not stop all work, given the owner's rule since 1 Dec 2026 that only catastrophic commands block by
   default and everything else warns (`scripts/unblock.js` header; CLAUDE.md "When ThumbGate Blocks You").

## Goals and non-goals

Goals:

- The Cursor shell gate always answers within a budget well under Cursor's 10 seconds.
- When the gate cannot finish (timeout, missing native module, crash from missing infrastructure), the command is
  allowed with a visible warning, **except** commands the catastrophic gates deny (`rm -rf /`, force-push, and the
  rest of `CATASTROPHIC_DECLARATIVE_GATE_IDS`): those are still denied.
- Real gate errors that are not missing infrastructure (for example input that is not JSON) still deny, as today
  (`tests/cursor-fail-closed.test.js`).
- The auto-update never swaps in a runtime whose installed native modules do not load, or whose `cursor-gate` does not answer
  a plain allow for `echo ok`.

Non-goals:

- Changing what any gate decides when the engine finishes in time.
- Making the engine itself faster.
- The Claude Code `gate-check` path. It already fails open on internal errors and is not in this design.
- The `localhost:3000` setting. The gate path does not use it (see Problem).

## Proposed design

### Where the budget lives

`scripts/cursor-shell-gate.js` gets a budgeted entry, `runCursorShellGateBudgeted(stdinText, options)`. It runs the
existing evaluation (`runCursorShellGate`) in a **child process** (`node scripts/cursor-shell-gate.js --evaluate`),
feeds it stdin, and starts a timer. A child process is needed because the slow part may be synchronous (loading a
native module, a synchronous database open): a timer in the same process cannot fire while the event loop is blocked.
The parent only requires `fs`, `path` and `child_process` before the child answers.

Budget: `THUMBGATE_CURSOR_GATE_BUDGET_MS`, default 6000, clamped to 500..9000. Cursor's limit is 10 s and the parent
also needs time to start Node and print.

`options.nodePath` overrides the Node binary for the child (tests, or a host that pins Node); it defaults to
`process.execPath`.

Callers that use it:

- `bin/cli.js` case `cursor-gate` (the `beforeShellExecution` hook every install wires).
- `scripts/cursor-shell-gate.js` run directly with no flag (older hook entries point at it; see
  `scripts/hook-runtime.js`).
- `runCursorPreToolGate` for Shell tools (the `preToolUse` hook), so the same command gets the same answer on both
  hooks.

`cursor-mcp-gate` is left as it is: it already answers allow on any error, and MCP calls are not what broke.

### How the answer is chosen

1. The child answers with one JSON line, as `main()` does today. In `--evaluate` mode the child does not run
   self-heal (`scripts/cursor-self-heal.js`, which adds missing ThumbGate entries to `~/.cursor/hooks.json` after a
   decision). Only the parent runs it, after printing, so it runs once per command and never inside the budget. If its evaluation throws, it classifies the error (below). A missing-infrastructure error makes it
   answer `{"permission":"allow", ..., "thumbgate_fallback":"infra"}`; any other error keeps today's deny.
2. The parent takes the child's last stdout line when it parses as JSON with a `permission` field. A normal
   verdict (no `thumbgate_fallback`) is returned unchanged: this is the path for every healthy run, and it keeps the
   engine's audit record, approve-once codes (a one-time code the person can use to let a blocked command run once)
   and messages.
3. The parent uses the **catastrophic floor** (next section) when any of these happen:
   - the budget runs out (the child is killed with SIGKILL);
   - the child answered with `thumbgate_fallback`;
   - the child exited without a parseable answer and its stderr matches the missing-infrastructure test.
   If the floor denies, the answer is deny with the floor's message (exit 2). Otherwise it is
   `{"permission":"allow","user_message":"ThumbGate ... command allowed. Run: npx thumbgate doctor"}`, where the
   middle names the reason (timed out after N s, or could not load a module).
4. A child that exits without a parseable answer for any other reason (for example a crash on bad input) gets
   today's fail-closed deny.

`thumbgate_fallback` never reaches Cursor: the parent removes it.

Missing-infrastructure test (`isMissingInfrastructureError(err)` for an error, and the same regex for stderr text):
error code `MODULE_NOT_FOUND`, `ERR_DLOPEN_FAILED`, `ECONNREFUSED` or `ETIMEDOUT`, or a message matching
`Could not locate the bindings file|onnxruntime|better[-_]sqlite3|Cannot find module|NODE_MODULE_VERSION|ERR_DLOPEN_FAILED`.
The two network codes cover a local socket or service an optional engine module may open. `Cannot find module` is
intentionally broad: a file missing from a broken install is missing infrastructure, not a verdict on the command.

### Catastrophic floor

`scripts/gates-engine.js` exports `evaluateCatastrophicFloor(rawInput)`: it canonicalizes the hook input, loads the
gates config the same way `evaluateGatesAsyncInner` does (default config, no harness), and returns
`evaluateCatastrophicDeclarativeGate(config, loadConstraints(), toolName, toolInput, execution)`. "No harness" means
no host-specific extra gate file (`harness-selector`) is merged in. That is the same
function and allowlist the full engine runs before everything else, so the floor and a full run agree on these
commands. The floor is `CATASTROPHIC_DECLARATIVE_GATE_IDS` in `scripts/gates-engine.js` (about line 395):
`force-push`, `git-reset-hard`, `git-clean-force`, `rm-rf-home-or-root`, `tailscale-october-access`,
`gitlab-sdlc-prompts`, `financial-control`, `oneshot-control`, `oneshot-goal-done`, `outbound-email-send`, the
task-scope lease gate and the rest of that set. Not in the floor, so warn-only while the check cannot finish: the
secret guard, self-protect, send rules, repeat-mistake gates and every rule learned from feedback. It writes no audit record and touches no lesson database or native module (checked: requiring
`scripts/gates-engine.js` loads neither).

The parent calls it only when it needs it (step 3), so a healthy run pays nothing extra. If requiring the engine or
evaluating the floor throws, the parent falls back to three built-in patterns, so the worst catastrophic commands
are still denied with a fully broken install: `rm -r`/`-rf` aimed at `/`, `/*`, `~`, `~/` or `$HOME`, and
`git push` with `--force`, `-f` or `--force-with-lease`.

### Runtime update

`scripts/runtime-auto-update.js`:

- `defaultInstall`: after the `--ignore-scripts` retry succeeds, run `npm rebuild better-sqlite3` in the staging
  prefix (errors ignored; the self-test decides). Only `better-sqlite3` needs a build: `onnxruntime-node` ships its
  CPU binaries, and its install script only downloads optional GPU files.
- `defaultSelfTest` gains two checks, in this order after `version`:
  - **native**: a `node -e` child, run from the staged package directory, resolves `better-sqlite3` from that
    directory, opens `:memory:` and closes it; then resolves `onnxruntime-node` and requires it. A module that does
    not resolve (`MODULE_NOT_FOUND`) is skipped, since a future release may drop it; one that resolves but does not
    load fails with reason `self-test-native`.
  - **cursor** (after the existing `gate-check`): `cursor-gate` with `{"command":"echo ok","cwd":<temp home>}` must
    exit 0 within 8 s and print `"permission":"allow"` with no `user_message`. A fallback answer carries a
    `user_message`, so a runtime that only passes by failing open is refused. Reason `self-test-cursor`.
- A failed self-test already leaves the old runtime in place (`refreshRuntime`), so nothing else changes there.

## Alternatives considered

- **A timer in the same process** (`Promise.race` with `setTimeout`). No extra process, but a synchronous hang (a
  native module load, a blocking database open) blocks the timer too, which is the failure we saw.
- **A worker thread.** It can time out a stuck main thread only by killing the whole process from the worker, and
  it shares the module state we are trying to isolate.
- **Drop `failClosed: true` from the Cursor hook entry.** Cursor would then allow every command on any timeout or
  crash, including `rm -rf /`, and the install code (`cursor-self-heal`) would have to rewrite every user's
  `hooks.json`. Our own fallback keeps the catastrophic floor.
- **Run the floor first, synchronously, in the parent on every call** (the original suggestion). It costs the engine
  require and a config load on every command (about 60 ms here) to save nothing on healthy runs, and a block found
  there would skip the engine's audit record. Running it only on the fallback path gives the same safety.

## Accepted trade-offs

- Every Cursor shell command now starts one extra Node process (about 25 ms, a Linux estimate; the bench in
  `docs/designs/2026-12-01-warm-gate-daemon.md` measured a 22 ms Node floor).
- A command that only a non-catastrophic gate or a learned rule would deny is allowed when the gate times out or
  cannot load a module. It carries a warning. This matches the default policy (only catastrophic commands block).
  An agent cannot easily make the gate slow on purpose, and the self-test now keeps broken runtimes out.
- The built-in fallback patterns are a short duplicate of three engine gates. They are used only when the engine
  itself cannot load.

## Files

- `scripts/cursor-shell-gate.js`: `runCursorShellGateBudgeted`, `isMissingInfrastructureError`,
  `--evaluate` mode in `main()`, budget for Shell in `runCursorPreToolGate`.
- `scripts/gates-engine.js`: export `evaluateCatastrophicFloor`.
- `bin/cli.js`: case `cursor-gate` calls the budgeted entry.
- `scripts/runtime-auto-update.js`: rebuild after the `--ignore-scripts` retry, native and cursor self-tests.
- `tests/cursor-gate-budget.test.js` (new).
- `tests/runtime-auto-update.test.js`: native self-test case.
- `package.json`: add the new test to `test:cursor-wiring`.
- `.changeset/cursor-gate-budget.md` (new).

## Detailed Implementation Plan

1. `gates-engine.js`: add and export `evaluateCatastrophicFloor`.
2. `cursor-shell-gate.js`:
   - `isMissingInfrastructureError(errOrText)`.
   - `budgetMs(env)` with the clamp.
   - `catastrophicFloorVerdict(stdinText)`: engine floor, else built-in patterns; returns a Cursor deny or null.
   - `runCursorShellGateBudgeted(stdinText, { budgetMs, nodePath, env })`: spawn
     `process.execPath [__filename, '--evaluate']`, write stdin, collect stdout/stderr, settle once on the first of
     timer, `close` or `error` (spawn failure counts as missing infrastructure). Clear the timer and kill the child on
     every path.
   - `main()`: `--evaluate` runs `runCursorShellGate` and prints, with the infra classification in its catch; with no
     flag it calls the budgeted entry, prints, self-heals and exits 2 on deny (today it exits 0 on deny; the
     `permission` field already blocks, and exit 2 matches `bin/cli.js`).
   - `runCursorPreToolGate`: Shell calls go through `runCursorShellGateBudgeted` with `fromPreToolUse` passed to the
     child as `--from-pretool`.
3. `bin/cli.js` `cursor-gate`: call `runCursorShellGateBudgeted`; keep the `.catch` deny for errors in the parent.
4. `runtime-auto-update.js` as above, with the native check as `nativeSelfTest(pkgDir)` so a test can point it at a
   fake install.
5. Tests (`node --test`), using `THUMBGATE_CURSOR_GATE_TEST_DELAY_MS` to make the child sleep synchronously and
   `THUMBGATE_CURSOR_GATE_TEST_THROW` to make it throw a given error code. Both are read only by the `--evaluate`
   child and only when `NODE_ENV=test`; a hook's environment comes from Cursor, not from the agent's shell.
   - delay 20 s, budget 1.5 s: `echo ok` answers allow with the timeout warning in under 5 s;
   - delay 20 s, budget 1.5 s: `rm -rf /` and `git push --force origin main` still deny;
   - throw `ERR_DLOPEN_FAILED`: allow with a warning, exit 0; `rm -rf /` denies;
   - throw a plain error: deny (fail closed unchanged);
   - input that is not JSON: deny;
   - a healthy `echo ok` answers allow with no `user_message`;
   - `thumbgate_fallback` never appears in the output;
   - `nativeSelfTest` on a fake install whose `better-sqlite3` throws `ERR_DLOPEN_FAILED` returns
     `self-test-native`, and `refreshRuntime` with that install does not swap.

## Rollout

Ships in the next patch release. After release, the Mac picks it up through the shim's daily check (or a manual
`--check-latest`), and a Cursor agent running `echo ok` is the end-to-end check.
