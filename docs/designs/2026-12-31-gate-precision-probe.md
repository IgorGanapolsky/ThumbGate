# Gate Precision Probe Runner & `thumbgate doctor` Integration (AGENT-4392 Part 3)

## Problem

ThumbGate already ships the 52-command gate precision probe corpus (`config/gate-precision-probes.json`, PR #7262) and the feature-branch `git push --force-with-lease` gate engine and parser (`scripts/security-baseline.js`, `scripts/gates-engine.js`, PR #7265), plus end-to-end regression tests (`tests/force-with-lease-precision.test.js`, PR #7268). However, operators running `thumbgate doctor` still have no automated self-test that exercises the real `bin/cli.js gate-check` hook path end-to-end against the 52-command corpus to detect false positives, false negatives, or broken runtime wiring in a live install.

Running probes naively against the operator's live environment is unsafe: inherited `THUMBGATE_*`, `GIT_*`, `CLAUDE_*`, `CODEX_*`, or shell startup variables can taint decisions, unguarded temp dirs or child processes can leak on timeout or signal, and slow doctor probes would regress unrelated CLI unit tests if they cannot be cleanly disabled in targeted test harnesses.

## Plan

Add a standalone, isolated gate-precision probe runner (`scripts/gate-precision-probe.js`) and integrate it into `thumbgate doctor` in `bin/cli.js`.

### Detailed Implementation Plan

1. **Probe suite loader (`loadProbeSuite` in `scripts/gate-precision-probe.js`):**
   - Reads `config/gate-precision-probes.json` (or an explicit `--suite` path) and fails closed (throws) if missing or if `cases` is not a non-empty array.
   - Expands synthetic secret fixture tokens via `scripts/secret-fixture-tokens.js` (`expandFixturePlaceholders`) immediately before sending stdin to `gate-check` so literal secret patterns never live in git.

2. **Isolated sandbox & sanitized environment (`buildSanitizedProbeEnv`):**
   - Strips inherited env vars matching `/^(?:THUMBGATE_|GIT_|BASH_FUNC_|CLAUDE_|CODEX_|RLHF_)/` plus `BASH_ENV`, `ENV`, `ZDOTDIR`, `SHELLOPTS`, `XDG_CONFIG_HOME`, `USERPROFILE`, `APPDATA`.
   - On POSIX, restricts `PATH` to absolute directories (`d.startsWith('/')`, fallback `/usr/bin:/bin`) so relative working-directory binaries cannot shadow `git` or `node`.
   - Creates a temporary directory (`fs.mkdtempSync`), initializes a throwaway git repo on branch `refs/heads/feature/probe-sandbox` via `execFileSync('git', ...)`, and pins `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `THUMBGATE_FEEDBACK_DIR`, `THUMBGATE_STATE_DIR`, `THUMBGATE_BLOCK_LOG='0'`, `THUMBGATE_TEST_FIXTURE='1'`, `THUMBGATE_NO_RATE_LIMIT='1'`, `THUMBGATE_NO_DELEGATE='1'`, `THUMBGATE_NO_AUTO_UPDATE='1'`, `THUMBGATE_NO_TELEMETRY='1'`, `DO_NOT_TRACK='1'`, and `THUMBGATE_IN_PRECISION_PROBE='1'`.

3. **Bounded concurrent subprocess execution (`probeSingleCase`, `runPrecisionProbe`):**
   - Spawns `process.execPath [cliPath, 'gate-check']` (`shell: false`, no shell interpolation) for each probe case using a bounded worker pool (`concurrency` clamped to `1..32`, default `min(8, max(2, os.cpus().length))`) and per-child timeout (`perProbeTimeoutMs`, default `10000ms`, floor `1000ms`).
   - Tracks every active child in a `Set`; kills timed-out children with `SIGKILL` and registers `SIGINT`/`SIGTERM` handlers that terminate all active children and remove `tmpDir` before exiting. Always cleans up in `finally`.
   - `classifyGateCheckOutput` fails closed to `{ decision: 'error', gate: null, reason }` on timeout, non-zero exit, empty stdout, or malformed/non-object JSON (parsing the last non-empty line of stdout). Maps `permissionDecision === 'deny'` or `decision === 'block'` to `'deny'`, `permissionDecision === 'ask'` to `'ask'`, and otherwise `'allow'`. Extracts `[GATE:<id>]` from the reason text.

4. **Metrics, fail-closed sync wrapper, and formatters:**
   - Computes `ok` (`falsePositives === 0 && falseNegatives === 0 && errors === 0`), `total`, `safeCount`, `dangerousCount`, `passed`, `falsePositives`, `falseNegatives`, `errors`, `precision` (`tp / (tp + fp)` or `1`), `recall` (`tp / (tp + fn)` or `1`), `failures`, and `results`.
   - For `expect === 'pass'`, only `actual === 'allow'` passes (`deny`/`ask` count as `falsePositives`; `error` counts as `errors`). For `expect === 'block'`, only `actual === 'deny'` passes (`allow`/`ask` count as `falseNegatives`; `error` counts as `errors`).
   - `runPrecisionProbeSync` invokes `scripts/gate-precision-probe.js --json --pkg-root <root>` via `cp.spawnSync` (`timeoutMs` default `60000`, `maxBuffer: 10 MiB`) so synchronous `thumbgate doctor` can run the async worker pool without refactoring `doctor` to async. On failure/unparseable output it returns `makeFallbackErrorReport(reason)` (`ok: false, errors: 1`).
   - `formatPrecisionSummary` renders a concise 1-line summary (plus failure details if `!ok`), and `formatProofTable` renders a per-case proof table for `--table`.

5. **`thumbgate doctor` integration (`bin/cli.js`) & test isolation:**
   - `thumbgate doctor --precision` runs only the precision probe (supporting `--json` and `--table`, setting `process.exitCode = 1` when `!precision.ok`).
   - Default `thumbgate doctor` runs `runPrecisionProbeSync` unless `--no-precision` is passed or `process.env.THUMBGATE_DOCTOR_NO_PRECISION === '1'`, prints `formatPrecisionSummary`, includes `gatePrecision` in `--json`, and fails closed (sets non-zero exit / unhealthy check) when `!gatePrecision.ok` and not skipped.
   - Five existing fast unit tests that invoke `thumbgate doctor` for unrelated checks (`tests/agent-readiness.test.js`, `tests/cli.test.js`, `tests/context-budget.test.js`, `tests/hold-teach-doctor.test.js`, `tests/mcp-wiring-user-level.test.js`) pass `THUMBGATE_DOCTOR_NO_PRECISION: '1'` so they stay fast while `tests/gate-precision-probe.test.js` covers the live probe end-to-end.

## Alternatives

1. **In-process calls to `evaluateSecurityBaseline` instead of spawning `bin/cli.js gate-check`:** Faster, but misses CLI argument parsing, hook stdin/stdout JSON contract, `gates-engine.js` declarative gates, and runtime startup failures. Rejected because `doctor` must verify the real installed hook path.
2. **Sequential child execution:** Simpler code, but 52 sequential Node startups take >20 seconds. Bounded worker concurrency (`<= 8` workers) finishes in ~2-4 seconds without exhausting runner file descriptors.
3. **Skip precision probe in default `thumbgate doctor`:** Leaves false-positive and false-negative regressions invisible unless operators remember `--precision`. Keeping it on by default with `--no-precision` / `THUMBGATE_DOCTOR_NO_PRECISION=1` gives real protection out of the box.

## Files

- `scripts/gate-precision-probe.js`: isolated probe runner, env sanitizer, output classifier, sync bridge, and summary/table formatters (EGM-protected path `scripts/gate-*.js`).
- `bin/cli.js`: wire `--precision`, `--no-precision`, `--table`, and `THUMBGATE_DOCTOR_NO_PRECISION=1` into `thumbgate doctor`.
- `package.json`: include `scripts/gate-precision-probe.js` in `files` and register `tests/gate-precision-probe.test.js` in `test:proof:truth`.
- `tests/gate-precision-probe.test.js`: unit and end-to-end tests for env sanitization, output classification, live 52-case corpus run, failure classification, and `thumbgate doctor --precision`.
- `tests/agent-readiness.test.js`, `tests/cli.test.js`, `tests/context-budget.test.js`, `tests/hold-teach-doctor.test.js`, `tests/mcp-wiring-user-level.test.js`: set `THUMBGATE_DOCTOR_NO_PRECISION: '1'` for unrelated doctor unit tests.
- `.changeset/agent-4392-gate-precision.md`: patch release note.
- `tests/package-budget/receipts/`: single package-budget receipt covering `scripts/gate-precision-probe.js`.

## Accepted trade-offs

- **Subprocess overhead in `thumbgate doctor`:** Spawning 52 `gate-check` children across up to 8 workers adds ~2-4s to interactive `thumbgate doctor` runs in exchange for full end-to-end verification of the real hook entrypoint. Operators can pass `--no-precision` when they want sub-second diagnostics.
- **`THUMBGATE_DOCTOR_NO_PRECISION=1` in unrelated doctor unit tests:** Avoids multiplying 52-child probe runs across unrelated unit suites while dedicated `tests/gate-precision-probe.test.js` verifies the default path end-to-end.
