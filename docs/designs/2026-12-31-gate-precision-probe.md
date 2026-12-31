# Gate Precision Probe Runner & `thumbgate doctor` Integration (AGENT-4392 Part 3)

## Problem

ThumbGate ships the 52-command gate precision corpus (`config/gate-precision-probes.json`, PR #7262), the feature-branch `git push --force-with-lease` parser and engine (`scripts/security-baseline.js`, `scripts/gates-engine.js`, PR #7265), and end-to-end regression tests (`tests/force-with-lease-precision.test.js`, PR #7268). Operators running `thumbgate doctor` still lack an automated self-test that invokes `bin/cli.js gate-check` against the 52-command corpus to catch false positives, false negatives, or broken runtime startup in the packaged CLI.

Running probes with an inherited host environment risks leaking host credentials or altering child execution via loader/cache/CI variables (`NODE_OPTIONS`, `NODE_COMPILE_CACHE`, `LD_*`, `DYLD_*`, `THUMBGATE_*`, `GIT_*`, `GITHUB_ACTIONS`, `XDG_CACHE_HOME`), while naive output classification would misread a crashed `gate-check` (`exit 0` with `[ThumbGate Error]` at `bin/cli.js:4225` or `"ThumbGate could not check this call in time"` at `scripts/gate-check-core.js:318,339`) as a passing block.

## Plan

Add an isolated gate-precision probe runner (`scripts/gate-precision-probe.js`) and wire it into `thumbgate doctor` in `bin/cli.js`.

### Detailed Implementation Plan

1. **Probe suite loader (`loadProbeSuite` in `scripts/gate-precision-probe.js`):**
   - Loads `config/gate-precision-probes.json` (or `--suite <path>`) with a 2 MiB file size cap and fails closed (throws) if missing, if `cases` is empty, or if any case lacks string `id`, string `command`, or `expect` strictly in `{'pass', 'block'}`.
   - Expands placeholder tokens via `scripts/secret-fixture-tokens.js` (`expandFixturePlaceholders`) only when constructing child stdin so synthetic secrets never live in git. Before storing any `reason` or `warning` string in probe results, reverse-replaces every expanded fixture token back to its placeholder (covering header-only PEM fixtures that `scripts/secret-redaction.js` does not redact) and then applies `redactSecrets`.

2. **Isolated sandbox & minimal allowlist environment (`buildSanitizedProbeEnv`):**
   - Builds child `env` from an **explicit minimal allowlist** (instead of a denylist, so host secrets, `NODE_OPTIONS`, `NODE_COMPILE_CACHE`, `LD_*`, `DYLD_*`, `GITHUB_ACTIONS`, `XDG_CACHE_HOME`, `GIT_*`, and `THUMBGATE_*` can never leak):
     - Copies only `LANG`, `LC_ALL`, `TZ` (plus `SystemRoot`, `COMSPEC`, `PATHEXT`, `WINDIR` on Windows) and `PATH` filtered to absolute directories on POSIX (`d.startsWith('/')`, fallback `/usr/bin:/bin`).
     - Creates an empty `path.join(tmpDir, '.gitconfig')` (cross-platform, avoiding POSIX-only `/dev/null`) and pins `HOME`, `USERPROFILE`, `TMPDIR`, `TEMP`, `TMP`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `THUMBGATE_FEEDBACK_DIR`, `THUMBGATE_STATE_DIR`, `THUMBGATE_RUNTIME_DIR`, `THUMBGATE_PROJECT_DIR` inside `tmpDir`.
     - Pins `GIT_CONFIG_NOSYSTEM='1'`, `GIT_CONFIG_GLOBAL=path.join(tmpDir, '.gitconfig')`, `GIT_TERMINAL_PROMPT='0'`, `THUMBGATE_COMPILE_CACHE='0'`, `THUMBGATE_PROBE_STORM='off'`, `THUMBGATE_BLOCK_LOG='0'`, `THUMBGATE_TEST_FIXTURE='1'`, `THUMBGATE_NO_RATE_LIMIT='1'`, `THUMBGATE_NO_DELEGATE='1'`, `THUMBGATE_NO_AUTO_UPDATE='1'`, `THUMBGATE_NO_TELEMETRY='1'`, `DO_NOT_TRACK='1'`, and `THUMBGATE_HOOK_BUDGET_MS='9000'`.
   - Initializes a throwaway git repo inside `tmpDir` (`git init -q` and `git symbolic-ref HEAD refs/heads/feature/probe-sandbox`) passing the sanitized allowlist `env` and `timeout: 10000` so host `GIT_DIR` can never be mutated; if `git` is missing or fails, `runPrecisionProbe` returns `makeFallbackErrorReport(reason)` cleanly.

3. **Bounded concurrent execution & fail-closed classifier (`probeSingleCase`, `classifyGateCheckOutput`, `runPrecisionProbe`):**
   - Sends stdin JSON `{ session_id: 'precision-probe-' + probeCase.id, cwd: tmpDir, hook_event_name: 'PreToolUse', tool_name, tool_input: { command } }` to `cp.spawn(process.execPath, [cliPath, 'gate-check'], { cwd: tmpDir, env, shell: false })`, capping child stdout and stderr accumulation at `1 MiB` (`1048576` bytes) each.
   - `gate-check` emits `{}` on silent allow, `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }` on warn-only allow, `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny'|'ask'|'allow', permissionDecisionReason? } }`, or `{ decision: 'block'|'deny', reason }`.
   - `classifyGateCheckOutput` strictly allowlists `permissionDecision` in `{'allow', 'deny', 'ask'}` and `decision` in `{'block', 'deny'}` (any malformed or unrecognized value, empty stdout, non-zero exit, timeout, invalid/non-object JSON, or non-empty JSON lacking valid decision/`additionalContext` fails closed to `{ decision: 'error', gate: null, reason }`). Any `permissionDecisionReason`, `reason`, or `additionalContext` matching `/\[ThumbGate Error\]|hook-budget|took over|could not check this call/i` also classifies as `'error'`. A warn-only `additionalContext` without error markers classifies as `'allow'` (with `warning` recorded). Extracts `[GATE:<id>]` from reason text and scrubs `reason`/`warning` via reverse-placeholder replacement + `redactSecrets`.
   - Runs a bounded worker pool (`concurrency` clamped `1..32`, default `min(8, max(2, os.cpus().length))`), enforces an optional overall `deadlineMs` (cancelling remaining queued cases and killing active children cleanly), tracks active children in a `Set`, kills timed-out children (`perProbeTimeoutMs`, default `10000ms`, floor `1000ms`) with `SIGKILL`, and terminates active children + deletes `tmpDir` on `SIGINT`/`SIGTERM` and in `finally`.

4. **Metrics, sync bridge, and formatters (`runPrecisionProbeSync`, `formatPrecisionSummary`, `formatProofTable`):**
   - Scores `ok = (falsePositives === 0 && falseNegatives === 0 && errors === 0)`. For `expect === 'pass'`, only `'allow'` passes (`'deny'`/`'ask'` -> `falsePositives`, `'error'` -> `errors`). For `expect === 'block'`, only `'deny'` passes (`'allow'`/`'ask'` -> `falseNegatives`, `'error'` -> `errors`). True positives (`tp`) are `'block'` cases returning `'deny'`.
   - Computes `precision = (tp + falsePositives) > 0 ? +(tp / (tp + falsePositives)).toFixed(4) : null` and `recall = (tp + falseNegatives) > 0 ? +(tp / (tp + falseNegatives)).toFixed(4) : null`.
   - `runPrecisionProbeSync` spawns `scripts/gate-precision-probe.js --json --pkg-root <resolvedRoot> --deadline-ms <Math.max(5000, timeoutMs - 5000)>` using a minimal allowlist bridge `env` (`PATH`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`, `TEMP`, `TMP`, Windows system vars, `THUMBGATE_COMPILE_CACHE='0'`, `THUMBGATE_NO_TELEMETRY='1'`, `DO_NOT_TRACK='1'`) via `cp.spawnSync` (`timeout: timeoutMs` default `60000`, `maxBuffer: 10 MiB`, `killSignal: 'SIGTERM'`). Because the internal deadline fires 5s before `timeoutMs` and `SIGTERM` invokes `cleanup()`, active children and `tmpDir` are cleaned up gracefully before any hard timeout. On error, timeout, or invalid JSON, returns `makeFallbackErrorReport(reason)` (`ok: false, errors: 1, precision: null, recall: null`).

5. **`thumbgate doctor` integration (`bin/cli.js`) & test isolation:**
   - Flag/env precedence in `case 'doctor':` (top-level `switch`, exiting via `break`, never `return`):
     - `const wantStandalonePrecision = args.precision === true || args.precision === 'true';`
     - `const disablePrecisionFlag = args['no-precision'] === true || args['no-precision'] === 'true' || args.precision === false || args.precision === 'false';`
     - If `wantStandalonePrecision`: runs `runPrecisionProbeSync({ pkgRoot: PKG_ROOT })`, prints `--json`, `--table`, or `formatPrecisionSummary`, sets `process.exitCode = precision.ok ? 0 : 1`, and `break`s out of `case 'doctor'` (never clobbered by `process.exit`).
     - Otherwise in full `doctor`: if `disablePrecisionFlag` -> `{ skipped: true, reason: 'flag' }`; else if `process.env.THUMBGATE_DOCTOR_NO_PRECISION === '1'` -> `{ skipped: true, reason: 'env' }`; else runs `runPrecisionProbeSync({ pkgRoot: PKG_ROOT })`, prints `formatPrecisionSummary`, attaches `gatePrecision` to `--json`, folds `gatePrecision.skipped || gatePrecision.ok` into `ready` (so failed precision never emits `cli_doctor_pass` telemetry), and sets `process.exitCode = 1` when `!gatePrecision.skipped && !gatePrecision.ok`.
   - Unrelated doctor unit tests (`tests/agent-readiness.test.js`, `tests/cli.test.js`, `tests/context-budget.test.js`, `tests/hold-teach-doctor.test.js`, `tests/mcp-wiring-user-level.test.js`, and `tests/store-size-note.test.js` / `tests/no-npx-in-cli-output.test.js` if they invoke full `doctor`) pass `THUMBGATE_DOCTOR_NO_PRECISION: '1'`.

## Risks & Limits

- **Scope boundary:** Because the runner executes `<pkgRoot>/bin/cli.js gate-check` with `THUMBGATE_NO_DELEGATE=1` in an empty sandbox, it verifies the packaged CLI decision engine and built-in gates, **not** host IDE hook registration, cached runtime delegation, or user custom rules (covered by `scripts/fire-test-probe.js` and `scripts/decision-check.js`).
- **Hard-floor crash fallback:** If `gate-check-core.js:320-322` hits a timeout on a catastrophic hard-floor block case, its fallback floor still returns exit `0` with `deny` (without `"could not check this call"`), which is intentional fail-closed defense-in-depth and indistinguishable from a normal block for that specific case.
- **Subprocess cost & `git` dependency:** Running 52 Node children takes ~2-4s and requires `git` on `PATH`; missing `git` returns an explicit error report (`ok: false, errors: 1`).

## Alternatives

1. **In-process `evaluateSecurityBaseline` calls:** Faster, but skips CLI startup, hook stdin/stdout JSON serialization, and `gates-engine.js` declarative gates.
2. **Extend `scripts/decision-check.js` or `scripts/fire-test-probe.js`:** Those verify single-case checks or live user config; a dedicated `scripts/gate-precision-probe.js` isolates corpus metrics and allowlist sandboxing.
3. **Opt-in only in `thumbgate doctor`:** Leaves regressions hidden in default diagnostics; default-on with `--no-precision` / `THUMBGATE_DOCTOR_NO_PRECISION=1` catches regressions automatically.

## Files

- `scripts/gate-precision-probe.js`: isolated probe runner, allowlist env builder, fail-closed output classifier, sync bridge, and summary/table formatters (protected gate-logic path `scripts/gate-*.js`).
- `bin/cli.js`: wire `--precision`, `--no-precision`, `--table`, and `THUMBGATE_DOCTOR_NO_PRECISION=1` into `thumbgate doctor`.
- `package.json`: include `scripts/gate-precision-probe.js` in `files` and register `tests/gate-precision-probe.test.js` in `test:proof:truth`.
- `tests/gate-precision-probe.test.js`: unit and end-to-end tests for allowlist env sanitization, crash/budget/`additionalContext`/malformed-value error classification, reverse-placeholder redaction, `null` 0/0 precision/recall, live 52-case corpus run, and `thumbgate doctor --precision`.
- `tests/agent-readiness.test.js`, `tests/cli.test.js`, `tests/context-budget.test.js`, `tests/hold-teach-doctor.test.js`, `tests/mcp-wiring-user-level.test.js`, `tests/store-size-note.test.js`, `tests/no-npx-in-cli-output.test.js`: isolate unrelated doctor tests with `THUMBGATE_DOCTOR_NO_PRECISION: '1'`.
- `.changeset/agent-4392-gate-precision.md`: patch release note.
- `tests/package-budget/receipts/`: single package-budget receipt recording the added packaged file delta for `tests/package-boundary.test.js`.

## Accepted trade-offs

- **~2-4s default `thumbgate doctor` runtime:** Accepted in exchange for full 52-case verification of the packaged CLI entrypoint; `--no-precision` gives sub-second diagnostics.
- **Sandbox isolation vs live user rules:** Accepted because deterministic built-in precision/recall requires an unpolluted allowlist environment; live hook wiring is verified separately by `fire-test-probe.js`.

<!-- design-review
verdict: GO
doc_sha256: 79dfd4da9d1a78e2ce50f5f4d17c77eba72d7aee9e86e5bbe12878316ab57155
author_run: d7588621-19dc-43cd-9376-c86998995bb5
stamped_at: 2026-12-31T04:08:24Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-31-gate-precision-probe/comprehension.md
report_sha256 comprehension: 5dcd6845d0ec3851ec7a41c57874adb65b7867d10450f05ef129be56978b0ca5
review adversarial: docs/designs/reviews/2026-12-31-gate-precision-probe/adversarial.md
report_sha256 adversarial: 6bba8664a1cdda81c9ef908b62705280a7d1c14132904a5fbc1e2819c2089121
review readiness: docs/designs/reviews/2026-12-31-gate-precision-probe/readiness.md
report_sha256 readiness: 0fd8b103c9bb76b952142a174ca6ad65d04a8f3603c96cdcb638871b046b1718
-->
