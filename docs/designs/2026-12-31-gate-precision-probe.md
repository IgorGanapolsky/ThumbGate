# Gate Precision Probe Runner & `thumbgate doctor` Integration (AGENT-4392 Part 3)

## Problem

ThumbGate ships the 52-command gate precision corpus (`config/gate-precision-probes.json`, PR #7262), the feature-branch `git push --force-with-lease` parser and engine (`scripts/security-baseline.js`, `scripts/gates-engine.js`, PR #7265), and regression tests (`tests/force-with-lease-precision.test.js`, PR #7268). Operators running `thumbgate doctor` still lack an automated self-test that invokes `bin/cli.js gate-check` against the 52-command corpus to catch false positives, false negatives, or broken runtime startup in the packaged CLI.

Running probes in an unsanitized host environment risks leaking host state or injecting code via inherited runtime/loader variables (`NODE_OPTIONS`, `LD_*`, `DYLD_*`, `THUMBGATE_*`, `GIT_*`, `CI`, `NODE_ENV`, `XDG_STATE_HOME`), while naive output classification would misread a crashed `gate-check` (`exit 0` with `[ThumbGate Error]` and `permissionDecision: "deny"` from `bin/cli.js:4222`) as a passing block.

## Plan

Add an isolated gate-precision probe runner (`scripts/gate-precision-probe.js`) and wire it into `thumbgate doctor` in `bin/cli.js`.

### Detailed Implementation Plan

1. **Probe suite loader (`loadProbeSuite` in `scripts/gate-precision-probe.js`):**
   - Loads `config/gate-precision-probes.json` (or `--suite <path>`) with a 2 MiB size cap and fails closed (throws) if missing, if `cases` is empty, or if any case lacks `id`, string `command`, or `expect` strictly in `{'pass', 'block'}`.
   - Expands placeholder tokens via `scripts/secret-fixture-tokens.js` (`expandFixturePlaceholders`) only in memory when building child stdin so real-looking test tokens never live in git; any `reason` text stored in probe output is scrubbed with `scripts/secret-redaction.js` (`redactSecrets`) so expanded tokens are never echoed back.

2. **Isolated sandbox & sanitized environment (`buildSanitizedProbeEnv`):**
   - Strips inherited variables matching `/^(?:THUMBGATE_|GIT_|BASH_FUNC_|CLAUDE_|CODEX_|RLHF_|LD_|DYLD_)/` plus `NODE_OPTIONS`, `NODE_PATH`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `SHELLOPTS`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `USERPROFILE`, `APPDATA`, `PWD`, `INIT_CWD`, `CI`, `NODE_ENV`, and `NODE_TEST_CONTEXT`.
   - On POSIX, keeps only absolute `PATH` entries (`d.startsWith('/')`, fallback `/usr/bin:/bin`).
   - Creates a temp directory (`fs.mkdtempSync`), runs `git init -q` and `git symbolic-ref HEAD refs/heads/feature/probe-sandbox` via `execFileSync('git', ...)` (failing closed to `makeFallbackErrorReport` if `git` is missing or fails), and pins:
     - `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `THUMBGATE_FEEDBACK_DIR`, `THUMBGATE_STATE_DIR`, `THUMBGATE_RUNTIME_DIR`, `THUMBGATE_PROJECT_DIR` inside `tmpDir` (isolates all local stores and project resolution);
     - `GIT_CONFIG_NOSYSTEM='1'`, `GIT_CONFIG_GLOBAL='/dev/null'`, `GIT_TERMINAL_PROMPT='0'` (blocks host git config and interactive prompts);
     - `THUMBGATE_BLOCK_LOG='0'` (disables block-log writes), `THUMBGATE_TEST_FIXTURE='1'` (marks synthetic test run), `THUMBGATE_NO_RATE_LIMIT='1'` (prevents probe burst throttling), `THUMBGATE_NO_DELEGATE='1'` (runs local packaged CLI directly instead of delegating to cached runtime), `THUMBGATE_NO_AUTO_UPDATE='1'` & `THUMBGATE_NO_TELEMETRY='1'` & `DO_NOT_TRACK='1'` (zero network/telemetry), and `THUMBGATE_HOOK_BUDGET_MS='9000'` (prevents the default 4000ms hook budget in `scripts/gate-check-core.js` from falling back to floor-only mode under concurrent worker load).

3. **Bounded concurrent execution & fail-closed classifier (`probeSingleCase`, `classifyGateCheckOutput`, `runPrecisionProbe`):**
   - Sends stdin JSON `{ session_id, cwd, hook_event_name: 'PreToolUse', tool_name, tool_input: { command } }` to `cp.spawn(process.execPath, [cliPath, 'gate-check'], { cwd: tmpDir, env, shell: false })`.
   - `gate-check` prints `{}` on silent allow or `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny'|'ask'|'allow', permissionDecisionReason?: string } }` (or top-level `{ decision: 'block', reason }`).
   - `classifyGateCheckOutput` fails closed to `{ decision: 'error', gate: null, reason }` on timeout, non-zero exit, empty stdout, invalid/non-object JSON, unrecognized non-empty JSON without a valid decision field, or any reason containing `[ThumbGate Error]`, `hook-budget`, or `took over` (preventing `bin/cli.js:4222` crash catches or hook-budget fallbacks from masquerading as valid blocks/allows). Extracts `[GATE:<id>]` from the reason text and scrubs `reason` with `redactSecrets`.
   - Runs a bounded worker pool (`concurrency` clamped `1..32`, default `min(8, max(2, os.cpus().length))`), tracks active children in a `Set`, kills timed-out children (`perProbeTimeoutMs`, default `10000ms`, floor `1000ms`) with `SIGKILL`, and cleans up active children + `tmpDir` on `SIGINT`/`SIGTERM` and in `finally`.

4. **Metrics, sync bridge, and formatters (`runPrecisionProbeSync`, `formatPrecisionSummary`, `formatProofTable`):**
   - Scores `ok = (falsePositives === 0 && falseNegatives === 0 && errors === 0)`. For `expect === 'pass'`, only `'allow'` passes (`'deny'`/`'ask'` increment `falsePositives`, `'error'` increments `errors`). For `expect === 'block'`, only `'deny'` passes (`'allow'`/`'ask'` increment `falseNegatives`, `'error'` increments `errors`). True positives (`tp`) are `'block'` cases returning `'deny'`.
   - Computes `precision = (tp + falsePositives) > 0 ? +(tp / (tp + falsePositives)).toFixed(4) : null` and `recall = (tp + falseNegatives) > 0 ? +(tp / (tp + falseNegatives)).toFixed(4) : null` (never reports `1` when 0/0).
   - `runPrecisionProbeSync` invokes `scripts/gate-precision-probe.js --json --pkg-root <resolvedRoot>` via `cp.spawnSync` (`timeoutMs` default `60000`, `maxBuffer: 10 MiB`, `killSignal: 'SIGKILL'`) so synchronous `thumbgate doctor` executes the async pool cleanly. On error, timeout, or invalid JSON, returns `makeFallbackErrorReport(reason)` (`ok: false, errors: 1, precision: null, recall: null`).

5. **`thumbgate doctor` integration (`bin/cli.js`) & test isolation:**
   - Flag/env precedence: `--precision` always runs the probe (overrides `--no-precision` and `THUMBGATE_DOCTOR_NO_PRECISION=1`), supporting `--json` and `--table` and setting `process.exitCode = 1` when `!precision.ok`. Without `--precision`, `--no-precision` skips with `{ skipped: true, reason: 'flag' }`, else `THUMBGATE_DOCTOR_NO_PRECISION === '1'` skips with `{ skipped: true, reason: 'env' }`, else `doctor` runs `runPrecisionProbeSync`, prints `formatPrecisionSummary`, includes `gatePrecision` in `--json`, and fails `doctor` when `!gatePrecision.ok`.
   - Unrelated unit tests invoking `thumbgate doctor` (`tests/agent-readiness.test.js`, `tests/cli.test.js`, `tests/context-budget.test.js`, `tests/hold-teach-doctor.test.js`, `tests/mcp-wiring-user-level.test.js`, plus `tests/store-size-note.test.js` and `tests/no-npx-in-cli-output.test.js` if affected) set `THUMBGATE_DOCTOR_NO_PRECISION: '1'`.

## Risks & Limits

- **Scope boundary (what is and is not verified):** Because the runner invokes `<pkgRoot>/bin/cli.js gate-check` directly with `THUMBGATE_NO_DELEGATE=1` inside an empty sandbox repo, it verifies the packaged CLI decision engine and built-in security gates, **not** the user's host IDE hook registration, cached runtime delegation, or project-specific custom rules. Host hook wiring remains covered by `scripts/fire-test-probe.js` and `scripts/decision-check.js`.
- **Subprocess cost & `git` dependency:** Running 52 Node children takes ~2-4s and requires `git` on `PATH`; missing `git` produces an explicit error report (`ok: false, errors: 1`) rather than silently passing.

## Alternatives

1. **In-process `evaluateSecurityBaseline` calls:** Faster, but misses CLI entrypoint startup, JSON stdin/stdout parsing, and `gates-engine.js` declarative gates.
2. **Extend `scripts/decision-check.js` or `scripts/fire-test-probe.js`:** Those verify single-case hook/doctor checks or live user config; keeping `scripts/gate-precision-probe.js` dedicated to the 52-case corpus keeps corpus metrics and sandbox isolation cleanly separated.
3. **Opt-in only in `thumbgate doctor`:** Leaves regressions undetected in default diagnostics; default-on with `--no-precision` / `THUMBGATE_DOCTOR_NO_PRECISION=1` catches regressions automatically while keeping fast opt-out.

## Files

- `scripts/gate-precision-probe.js`: isolated probe runner, env sanitizer, fail-closed output classifier, sync bridge, and summary/table formatters (protected gate-logic path `scripts/gate-*.js`).
- `bin/cli.js`: wire `--precision`, `--no-precision`, `--table`, and `THUMBGATE_DOCTOR_NO_PRECISION=1` into `thumbgate doctor`.
- `package.json`: add `scripts/gate-precision-probe.js` to `files` and register `tests/gate-precision-probe.test.js` in `test:proof:truth` (CI test script).
- `tests/gate-precision-probe.test.js`: unit and end-to-end tests for env sanitization, crash/budget error classification, `null` 0/0 precision/recall, live 52-case corpus execution, and `thumbgate doctor --precision`.
- `tests/agent-readiness.test.js`, `tests/cli.test.js`, `tests/context-budget.test.js`, `tests/hold-teach-doctor.test.js`, `tests/mcp-wiring-user-level.test.js`, `tests/store-size-note.test.js`, `tests/no-npx-in-cli-output.test.js`: set `THUMBGATE_DOCTOR_NO_PRECISION: '1'` where unrelated doctor unit tests run.
- `.changeset/agent-4392-gate-precision.md`: patch release note.
- `tests/package-budget/receipts/`: single package-budget receipt recording the added packaged file delta for `tests/package-boundary.test.js`.

## Accepted trade-offs

- **~2-4s default `thumbgate doctor` runtime:** Accepted in exchange for executing the full 52-case corpus against the real packaged CLI entrypoint; operators can pass `--no-precision` for sub-second checks.
- **Sandbox isolation vs live user rules:** Accepted because deterministic built-in precision/recall requires an unpolluted environment; live hook wiring is already verified separately by `fire-test-probe.js`.
