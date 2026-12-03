# Cursor shell gate time budget and safe runtime updates (`cursor-gate-budget`)

Status: draft 5, 3 Dec 2026. Area: gate logic (`scripts/cursor-shell-gate.js`, `scripts/gates-engine.js`).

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
`~/.thumbgate/runtime` (the "runtime"). At most every 4 hours a hook starts `runtime-auto-update.js --check-latest`
(`scheduleLatestCheck`). When npm
has a newer version, `refreshRuntime` installs it into a staging folder next to the runtime (`<runtime>.next-<id>`),
runs `defaultSelfTest` against it, and only if that passes renames the old runtime to `<runtime>.prev` and the
staging folder into its place (the "swap"). If the swapped-in copy then fails the same self-test, the old one is
put back.

Two hypotheses for the trigger, neither reproduced live:

- **An unbuilt native module.** `defaultInstall()` retries a failed `npm install` with `--ignore-scripts` (npm 12
  refuses unapproved install scripts with EALLOWSCRIPTS). That skips the `better-sqlite3` build
  (`prebuild-install || node-gyp rebuild`). `onnxruntime-node` 1.30 ships its CPU binaries in the package, so it
  loads without scripts. The self-test that guards the swap (`defaultSelfTest`) only runs `version` and `gate-check`
  with a Claude `Read` payload, which never loads the native modules, so such a runtime passes and is swapped in.
  On its own this gives a fast deny ("could not check this command"), not a timeout, but it is a real gap.
- **A slow first run.** The Cursor path runs the engine asynchronously (`runAsync`), which reaches semantic lesson
  retrieval (looking up lessons learned from earlier thumbs-down feedback through embeddings, `lesson-retrieval.js`,
  `vector-store.js`). A first run in a fresh runtime may load or download an embedding model, which is slow once and
  fast afterwards. That fits "broken for a while, then fine with no rebuild".

The design does not depend on which one it was: the budget and fallback cover any slow or failing check, and the
new self-tests refuse a runtime whose native modules do not load or whose Cursor check is slow or falls back.

Two separate defects follow, whatever the exact trigger was:

1. The Cursor shell gate has no time budget of its own. Anything slow or stuck in the engine runs into Cursor's
   10 seconds, and `failClosed: true` turns that into "every command is blocked".
2. The gate treats "a native module could not load" the same as "this command is dangerous": both deny. A broken
   install should not stop all work. Since 1 Dec 2026 the engine's default is that only the default hard blocks
   refuse a call and everything else warns (`DEFAULT_HARD_BLOCK_GATE_IDS` and `gateBlocks()` in
   `scripts/gates-engine.js`; `scripts/unblock.js` header).

## Goals and non-goals

Goals:

- The Cursor shell gate always answers within a budget well under Cursor's 10 seconds.
- When the full check cannot finish (timeout, or a native module that does not load), every call that **blocks by
  default** is still denied (the blocking floor, below), and anything else is allowed with a visible warning. With
  strict enforcement on, the command is denied instead.
- Any other gate error (input that is not JSON, a ThumbGate file missing mid-swap, a crash) still denies, as today
  (`tests/cursor-fail-closed.test.js`).
- The auto-update never swaps in a runtime whose installed native modules do not load, or whose `cursor-gate` does
  not answer a plain allow for `echo ok`.

Non-goals:

- Changing what any gate decides when the engine finishes in time.
- Making the engine itself faster, or putting timeouts on its own git subprocesses (follow-up, see Risks).
- The Claude Code `gate-check` path. It already fails open on internal errors and is not in this design.
- The `localhost:3000` setting. The gate path does not use it (see Problem).

## Proposed design

### Where the budget lives

`scripts/cursor-shell-gate.js` gets a budgeted entry, `runCursorShellGateBudgeted(stdinText, options)`. It runs the
existing evaluation (`runCursorShellGate`) in a **child process** (`node scripts/cursor-shell-gate.js --evaluate`),
feeds it stdin, and starts a timer. A child process is needed because the slow part may be synchronous (loading a
native module, a synchronous database open, a git call): a timer in the same process cannot fire while the event
loop is blocked. The child is spawned `detached` (its own process group, except on Windows) and on timeout the
whole group is killed with SIGKILL, so a hung git or other grandchild does not outlive it. `options.nodePath`
overrides the Node binary (tests); it defaults to `process.execPath`.

Budget: `THUMBGATE_CURSOR_GATE_BUDGET_MS`, default 6000, clamped to 500..6500. The fallback floor (below) gets
`min(2000, 9000 - elapsed)` ms, where elapsed counts from the **start of the parent process**
(`Date.now() - process.uptime()`), so Node start and loading `cli.js` are inside the 9 s. On any fallback the parent
skips self-heal and exits right after printing. Worst case: 9 s plus printing, under Cursor's 10 s, whatever the
start-up cost (a full healthy `cursor-gate` takes about 0.2 s on Linux; a cold Mac start only shortens the floor's
share). The shim's own shell start before Node is outside this count.

Callers that use it:

- `bin/cli.js` case `cursor-gate` (the `beforeShellExecution` hook every install wires).
- `scripts/cursor-shell-gate.js` run directly with no flag (older hook entries point at it; see
  `scripts/hook-runtime.js`). It keeps exiting 0 (the `permission` field decides), as today.
- `runCursorPreToolGate` for Shell tools (the `preToolUse` hook), so the same command gets the same answer on both
  hooks.

`cursor-mcp-gate` is left as it is: it already answers allow on any error, and MCP calls are not what broke.

### How the answer is chosen

1. The `--evaluate` child answers with one JSON line, as `main()` does today. It does not run self-heal
   (`scripts/cursor-self-heal.js`, which adds missing ThumbGate entries to `~/.cursor/hooks.json` after a decision);
   only the parent runs it, after printing. If the evaluation throws a **missing-infrastructure** error (below), the
   child answers `{"permission":"allow","thumbgate_fallback":"infra","thumbgate_fallback_reason":<code>}`; any other
   error keeps today's deny.
2. A normal verdict (no `thumbgate_fallback`) is returned unchanged. This is the path for every healthy run and keeps
   the engine's audit record, approve-once codes (a one-time code the person can use to let a blocked command run
   once) and messages.
3. On a timeout or a `thumbgate_fallback` answer, the parent runs the **fallback**:
   - strict enforcement on (`THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live`, the engine's own
     `resolveGovernanceMode` rule): deny;
   - otherwise the blocking floor runs in a second child (`--floor`) under the deadline above. Its environment sets
     `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` to `core.fsmonitor=false` and
     `core.untrackedCache=false`, plus `GIT_OPTIONAL_LOCKS=0`, so a project's fsmonitor hook cannot stall the
     floor's own git calls (`GIT_CONFIG_PARAMETERS` is removed from that environment so it cannot override them).
     A floor deny is returned. A floor that answered and found nothing gives
     `{"permission":"allow","user_message":"ThumbGate <reason>; command allowed. Run: npx thumbgate doctor"}`;
   - a floor that timed out, crashed or could not load the engine gives a **deny** ("its safety floor could not
     run"), audited from the parent as `cursor-gate-fallback-floor-unavailable`. Nothing vouched for the command.
     This cannot bring back the original outage: the floor loads no native module and no lesson retrieval, so the
     two suspected causes leave it working.
4. A child that exits without a parseable answer gets today's fail-closed deny. That includes a runtime caught
   mid-swap, where the child script itself is missing.

The markers `thumbgate_fallback` and `thumbgate_floor` never reach Cursor.

Missing infrastructure (`isMissingInfrastructureError(err)`), judged on error codes, never on free text that could
quote the command:

- `ERR_DLOPEN_FAILED` (a native addon that does not load);
- `MODULE_NOT_FOUND` for a bare package name (for example `better-sqlite3`), never a relative or absolute path and
  never a file under the ThumbGate package, so a half-swapped runtime fails closed;
- an error with no code whose message **starts with** `Could not locate the bindings file` (the `bindings` package's
  error for an unbuilt addon). A `SyntaxError` that quotes that text from the input does not start with it.

### Blocking floor

`scripts/gates-engine.js` exports `evaluateBlockingFloor(rawInput)`. It covers the unconditional hard floor and every
declarative gate that blocks by default, minus lesson retrieval:

1. `evaluateUnconditionalHardFloor(input)` (secret guard, canary file, security scan, financial floor, self-protect,
   thumbs-down holds and send rules, repeat-after-deny), the same function `runAsyncCore` runs first; a deny is
   returned.
2. Every declarative gate with `action: "block"` and no metrics whose id is in `CATASTROPHIC_DECLARATIVE_GATE_IDS`
   or for which `gateBlocks(id)` is true: the default hard blocks (`DEFAULT_HARD_BLOCK_GATE_IDS`: force-push,
   git-reset-hard, git-clean-force, rm-rf-home-or-root, bulk destroy, secret exfiltration, canary, self-protect,
   outbound-message-as-user, ...), `protected-branch-push`, blocks earned from the person's own thumbs-down
   (`hardDeny`, registered while the config loads), opted-in gates (`THUMBGATE_HARD_BLOCK_GATES`) and every gate in
   strict mode. The config is loaded the same way as a full run (`selectHarness` plus `loadGatesConfig`, which merges
   learned and owner gates). Matching uses the engine's own `matchGate`, `when` and `unless` checks, with affected
   files, governance state and constraints computed once per pass (as the full run's `sharedAffectedAsync`).
3. Gates that need an admin override (`adminOverride.required`, for example `outbound-email-send`) deny: no override
   is consumed on this path.
4. If nothing matched, the same loop runs again on `canonicalRetryInput(toolName, toolInput)`, the second pass
   `evaluateGatesAsync` makes, so `/usr/bin/git push origin main`, `"git" push origin main` and
   `sudo git push origin main` are caught by `protected-branch-push` exactly as in a full run.

Not in the floor: the structural evaluators of the full run (`local-only-remote-side-effect`,
`stateful-helper-script-bypass`, `stealth-memory-injection`, `boosted-risk-tag-default-deny`, the memory guard,
workflow sentinel, broker receipts, sequence state) and the opt-in knowledge-conflict deny
(`THUMBGATE_STRICT_KNOWLEDGE_CONFLICT`, which needs lesson retrieval). None of them is a default block; a person who
opted one of them in loses it during a fallback (Accepted trade-offs). A secret deny from the floor carries no
approve-once code (that channel is set only on the full path), and a hard-floor check that writes its own audit
record can produce a second record next to the fallback one.

Every fallback writes one audit record with the hook name (`beforeShellExecution` or `preToolUse`): the floor child
writes `cursor-gate-fallback` (allowed) or the floor gate that denied, and the parent writes
`cursor-gate-fallback-floor-unavailable` when the floor could not answer. The fallback rate is visible in the audit
trail. (Draft 3 had built-in regex patterns for a floor that could not answer; they are gone, since that case now
denies.)

### Runtime update

`scripts/runtime-auto-update.js`:

- `defaultInstall(prefix, version, runner)`: after the `--ignore-scripts` retry succeeds, run `npm rebuild better-sqlite3` in the staging
  prefix (errors ignored; the self-test decides). Only `better-sqlite3` needs a build.
- `defaultSelfTest` gains two checks:
  - **native** (after `version`): `nativeSelfTest(pkgDir)` runs a `node -e` child that resolves `better-sqlite3`
    from the staged package, opens `:memory:`, runs `select 1` and closes it, then resolves and requires
    `onnxruntime-node`. A module that does not resolve inside the install (a copy in a parent folder does not
    count) is skipped, since a release may drop it. A module that resolves but does not load fails with reason
    `self-test-native` **only when it is a regression**: the same check passes on the runtime being replaced
    (`baselineDir`: the live runtime before the swap, `<runtime>.prev` after it). On a machine where the module never
    built (npm 12 refusing scripts and the rebuild alike), updates are not frozen: the Cursor gate's fallback covers a
    missing module, and the cursor check below still has to pass.
  - **cursor** (after the existing `gate-check`): `cursor-gate` with `{"command":"echo ok","cwd":<temp home>}` must
    exit 0 within 8 s and print `"permission":"allow"` with no `user_message`. A timeout or missing-module fallback
    carries a `user_message`, so a runtime that only passes by falling back is refused (reason `self-test-cursor`).
- A failed self-test already leaves the old runtime in place (`refreshRuntime`), so nothing else changes there.

## Alternatives considered

- **A timer in the same process** (`Promise.race` with `setTimeout`). No extra process, but a synchronous hang blocks
  the timer too.
- **A worker thread running the engine while the main thread keeps the timer.** It works for the timer, but a worker
  stuck in a synchronous native call cannot be stopped reliably, and grandchild processes (git) it started are not
  killed with it. A process group is simpler to kill.
- **Drop `failClosed: true` from the Cursor hook entry.** Cursor would then allow every command on any timeout or
  crash, including `rm -rf /`, and `cursor-self-heal` would have to rewrite every user's `hooks.json`.
- **Fail closed with a fast, clear deny plus a self-heal rebuild.** Safe, but it is today's outage in a faster form:
  every command is blocked until the rebuild succeeds, and a slow first run is not fixed by a rebuild.
- **The warm gate daemon** (`docs/designs/2026-12-01-warm-gate-daemon.md`). Parked for a security reason (a same-uid
  process can impersonate the socket), and it does not bound a slow evaluation either.
- **Only the catastrophic declarative list as the floor** (drafts 1 and 2). Rejected in review: it would let secret
  exfiltration, self-protect and earned blocks through during a fallback.
- **A circuit breaker that turns repeated fallbacks into denies.** It brings the outage back on a genuinely broken
  install. With the blocking floor (and a deny whenever the floor cannot answer), a forced fallback only drops what
  is warn-only by default anyway, and strict mode denies.
- **Allow on a floor that cannot answer, with regex patterns as a last line** (draft 3). Rejected in review: the
  same git hang that stalls the full check can stall the floor, which would reduce enforcement to a few patterns.

## Risks and mitigations

- **An agent forces the fallback** (for example a slow `core.fsmonitor` hook in the project so the engine's git calls
  hang, or deleting a native binary in the runtime). Mitigation: the blocking floor keeps the hard floor and every
  declarative default block (with the canonical second pass), and runs with fsmonitor and the untracked cache off;
  if it still cannot answer, the command is denied. So the agent gains what is warn-only by default, plus any
  structural evaluator the person opted in (listed under Blocking floor); strict mode denies; each fallback is
  audited. Another git stall (a clean filter, a slow file system) makes the floor time out, which denies: a
  self-inflicted block, not a bypass. Follow-up: the same git settings on the full check, and the runtime folder in
  self-protect.
- **The floor itself is slow** (it calls git for affected files and project identity, once per pass). Mitigation:
  its own child and deadline; a miss denies. Measured here: `git add . && git commit -m x` in this repository took
  0.26 s in the floor.
- **Windows:** the child is not detached there, so on a timeout only the child is killed and a hung git grandchild
  can outlive it. Follow-up: `taskkill /T /F`.
- **Killing the child mid-write** of a state file (`saveJSON` is a plain `writeFileSync`). Cursor already kills a hook
  at 10 s today, so this is not new. Follow-up: atomic writes.
- **An approve-once code consumed just before a kill** is lost; the person asks for a new one.
- **A slow first run that downloads a model** is cut at 6 s each time and keeps falling back (with every default
  block still enforced) until a run finishes in time. Follow-up: warm the embedding model after a swap.
- **The native check runs under the updater's Node**, which is the shim's Node, the same one the hooks use.
- **The cursor self-test could be slow for reasons that do not matter** (a cold model download) and refuse every
  update. Measured here: the whole `defaultSelfTest`, including the new checks, took 0.47 s in an empty temp home;
  with no lessons, retrieval loads no model. A refusal leaves the old, working runtime in place and records the
  reason code (`self-test-cursor`) in the update state file.

## Accepted trade-offs

- Every Cursor shell command now starts one extra Node process per hook (`beforeShellExecution` and, where wired,
  `preToolUse`); about 25 ms each, a Linux estimate (the warm-daemon bench measured a 22 ms Node floor).
- During a fallback, non-default warn gates, lesson context, the structural evaluators and the opt-in
  knowledge-conflict deny are skipped; the hard floor and every declarative default block are kept.
- A machine whose native module never built keeps updating (the regression rule); its Cursor gate relies on the
  fallback whenever the full check needs that module.
- When both the full check and the floor are stuck, the command is denied. That is today's behaviour, now reached in
  about 8.5 s instead of at Cursor's timeout, and only when the floor is stuck too.

## Files

- `scripts/cursor-shell-gate.js`: `runCursorShellGateBudgeted`, `isMissingInfrastructureError`,
  `isFallbackVerdict`, `--evaluate` and `--floor` modes in `main()`, budget for Shell in `runCursorPreToolGate`.
- `tests/package-boundary.test.js`: package size ceiling 12.08 -> 12.10 MB (measured 12,089,237 bytes).
- `scripts/gates-engine.js`: export `evaluateBlockingFloor`.
- `bin/cli.js`: case `cursor-gate` calls the budgeted entry.
- `scripts/runtime-auto-update.js`: rebuild after the `--ignore-scripts` retry, `nativeSelfTest`, cursor self-test.
- `tests/cursor-gate-budget.test.js` (new).
- `tests/runtime-auto-update.test.js`: native self-test case.
- `package.json`: add the new test to `test:cursor-wiring`.
- `.changeset/cursor-gate-budget.md` (new).

## Detailed Implementation Plan

1. `gates-engine.js`: add and export `evaluateBlockingFloor` as above.
2. `cursor-shell-gate.js`: the helpers above; `runChild(args, stdin, limit)` spawns this file detached, kills the
   group on timeout and resolves `{answer, timedOut}`; `fallbackVerdict` (strict, floor child with the git
   environment, deny and audit when the floor cannot answer), which marks its answer with a non-serialized symbol;
   `main()` modes `--evaluate` (with the infra classification in its catch) and `--floor`; no flag calls the
   budgeted entry, prints, self-heals unless the answer is a fallback, exits 0.
3. `bin/cli.js` `cursor-gate`: call `runCursorShellGateBudgeted`; skip self-heal on a fallback (`isFallbackVerdict`);
   keep exit 2 on deny and the `.catch` deny.
4. `runtime-auto-update.js` as above.
5. Tests (`node --test`). Test hooks `THUMBGATE_CURSOR_GATE_TEST_DELAY_MS` (synchronous sleep) and
   `THUMBGATE_CURSOR_GATE_TEST_THROW` (throw a given code, or `bindings` for the bindings message) are read only by
   the `--evaluate` child and only when `NODE_TEST_CONTEXT` is set, which the Node test runner sets and a hook's
   environment does not:
   - delay 20 s, budget 1.5 s: `echo ok` answers allow with the timeout warning in under 5 s; `rm -rf /`,
     `git push --force origin main`, a curl carrying a fake AWS key and `pkill -f thumbgate` still deny;
   - delay: `git push origin main` (protected-branch-push, run in a repository) denies and is audited; `echo ok`
     is allowed and audited as `cursor-gate-fallback`;
   - delay plus a floor delay (`THUMBGATE_CURSOR_GATE_TEST_FLOOR_DELAY_MS`, same `NODE_TEST_CONTEXT` rule): `echo ok`
     is denied in under 7 s and audited as `cursor-gate-fallback-floor-unavailable`;
   - strict mode with the delay: deny;
   - throw `ERR_DLOPEN_FAILED` or the bindings message: allow with a warning, exit 0; `rm -rf /` denies;
   - throw a plain error, or input that is not JSON: deny;
   - test hooks ignored without `NODE_TEST_CONTEXT`;
   - a healthy `echo ok` answers allow with no `user_message` and no marker;
   - classification: a JSON `SyntaxError` quoting the bindings text and `MODULE_NOT_FOUND` for `./gates-engine` are
     not missing infrastructure; budget clamp;
   - `THUMBGATE_CURSOR_GATE_TEST_BREAK_NATIVE=1` (same rule; makes `better-sqlite3`, `onnxruntime-node` and
     `@lancedb/lancedb` throw `ERR_DLOPEN_FAILED` in both children) with the delay: the floor still answers,
     `echo ok` is allowed with a warning and `rm -rf /` denies;
   - delay, run in a repository: `/usr/bin/git push origin main`, `"git" push origin main` and
     `sudo git push origin main` deny (canonical second pass);
   - delay, in a temp repository with `core.fsmonitor` set to `sleep 30; false`: `git add . && git commit -m x` is
     answered in under 7 s and not as floor-unavailable;
   - `node bin/cli.js cursor-gate` (the wired hook) with the delay: `rm -rf /` exits 2, `echo ok` exits 0 with the
     warning, and no `~/.cursor/hooks.json` appears in the temp home (self-heal skipped);
   - `nativeSelfTest` on a fake install whose `better-sqlite3` throws `ERR_DLOPEN_FAILED` returns `self-test-native`,
     a missing module is skipped; `refreshRuntime` with that install does not swap when the live runtime's module
     loads (regression), and is not refused for `self-test-native` when the live one is broken too;
   - `defaultSelfTest` on a fake CLI whose `cursor-gate` answers allow with a `user_message` returns
     `self-test-cursor`;
   - `defaultInstall` with an injected npm runner: when the first install throws, it retries with `--ignore-scripts`
     and then runs `rebuild better-sqlite3`.

   Checkpoints: after step 1, `node --test tests/catastrophic-default-deny.test.js`; after steps 2 and 3,
   `node --test tests/cursor-gate-budget.test.js tests/cursor-fail-closed.test.js tests/cursor-shell-gate.test.js`;
   after step 4, `node --test tests/runtime-auto-update.test.js`; then `tests/package-boundary.test.js`.
   The `preToolUse` Shell path goes through the same `runCursorShellGateBudgeted`; it has no separate test.

## Rollout

Ships in the next patch release. After release, the Mac picks it up through the shim's daily check (or a manual
`--check-latest`), and a Cursor agent running `echo ok` is the end-to-end check. Success: no Cursor timeouts, and
`cursor-gate-fallback` audit records stay rare. If fallbacks show up on healthy installs, raise the budget or
revert the release.

<!-- design-review
verdict: GO
doc_sha256: 5fed98c4fdfdc55b85f606801c8d1202890d8eef579fcff8f745b12923273f85
author_run: session_01XTbxEambYJryMhrfrmtP8m
stamped_at: 2026-12-03T17:17:13Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-03-cursor-gate-budget/comprehension.md
report_sha256 comprehension: 99520c037d0c616ad5de06a0e3b379fff5066419a590d56187da352ac2939bae
review adversarial: docs/designs/reviews/2026-12-03-cursor-gate-budget/adversarial.md
report_sha256 adversarial: 78f7124d77cb37ebe1b48fc6e93f9e0699e0951e09f0cbfbbcf5dd34328e9cdd
review readiness: docs/designs/reviews/2026-12-03-cursor-gate-budget/readiness.md
report_sha256 readiness: 6bfbf0a9089c0ae3eea2eb086ca52c01d52c8eafec77e8f1a16df425f8ac3db8
-->
