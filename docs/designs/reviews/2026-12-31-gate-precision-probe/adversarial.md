---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-31-gate-precision-probe.md
doc_sha256: 78ca980768e4c47cca1cbc1614c0eb5e021cb0f459c678e50df7b2d787f03abc
reviewer_run: a5b114e9-9fc2-45f6-b38c-ce4d655640de
verdict: GO
blockers: 0
---

Adversarial Design Critic Review (Round 3) — docs/designs/2026-12-31-gate-precision-probe.md

- **Major** (Plan §3-4): `runPrecisionProbeSync` used `killSignal: 'SIGKILL'` on its 60s timeout, bypassing `runPrecisionProbe`'s `SIGTERM` handler and `finally` cleanup and risking orphaned `gate-check` children and leaked `tmpDir`. -> Resolved in final revision: `runPrecisionProbeSync` now uses `killSignal: 'SIGTERM'` and passes `--deadline-ms` (`max(5000, timeoutMs - 5000)`) so the worker runs cleanup before timeout.
- **Major** (Plan §3-4): (1) `runPrecisionProbeSync` did not sanitize `env` for the bridge worker (`NODE_OPTIONS`/`LD_*`/`DYLD_*` could corrupt stdout JSON). (2) `classifyGateCheckOutput` should strictly allowlist `permissionDecision` (`allow|deny|ask`) and `decision` (`block|deny`) so malformed values fail closed to `error`, and `probeSingleCase` should cap stdout/stderr buffers. -> Resolved in final revision: bridge spawns with minimal allowlist env, classifier allowlists valid decision values, and `probeSingleCase` caps stdout/stderr at 1 MiB.
- **Major** (Plan §5, `bin/cli.js:265-281,6489,6646-6649`): `case 'doctor'` is in a top-level `switch` (use `break`, not `return`); fold `!gatePrecision.ok` into `ready` so failed precision does not emit `cli_doctor_pass` telemetry; handle `--precision=true` string from `parseArgs`. -> Resolved in final revision: `case 'doctor'` uses `break`, folds `!gatePrecision.ok` into `ready`, and accepts both boolean `true` and string `'true'`/`'false'`.
- **Nit** (Plan §2, Risks): Pin `TMPDIR` alongside `TEMP`/`TMP` for POSIX `git`, and note hard-floor crash exit-0 behavior (`gate-check-core.js:320-322`). -> Resolved in final revision.

Blockers: 0
Verdict: GO
