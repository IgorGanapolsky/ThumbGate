---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-28-agent-4421-ci-cwd-scoping.md
doc_sha256: 84b6454844c659e82b4309a2e19aab353aca848faa17057088e9801d92edd74d
reviewer_run: a66ccc94-6fee-43d3-994e-a46f8e6213a9
verdict: GO
blockers: 0
---

## Verdict: GO (0 Blockers, 5 Majors, 2 Nits)

### Findings Raised & Resolution in `a89455a69`

1. **Major — `core.fsmonitor` timeout causality (Overview, CUJ 1):** Clarified that `evaluateBlockingFloor` previously ran `extractAffectedFiles` multiple times against the full 4,761-file `ThumbGate` checkout (`process.cwd()`) instead of the 1-file fixture repo (`input.cwd`), exhausting `FLOOR_DEADLINE_MS` (`2000ms`), and that scoping to `repo` bounds git inspection to the fixture under `FLOOR_GIT_ENV`.
2. **Major — `input.cwd` to `options.cwd` extraction boundary:** Added explicit `effectiveCallCwd(input, options)` returning `options.cwd || input.cwd || input.workspace_roots?.[0]` and specified fallback extraction inside `evaluateBlockingFloor`, `evaluateDeclarativeBlocks`, `runAsyncCore`, and `runCore`.
3. **Major — Fallback precedence and `resolveFeedbackDir` contract:** Documented the exact 6-step precedence in unified `resolveAutoStoreDir(options)` shared by `getFeedbackLogPath(options)` and `getAutoGatesPath(options)`.
4. **Major — Unstated prerequisites and undefined project-specific concepts:** Defined `adr-check`, `gate-check`, `--floor`, Free vs. Pro tier caps, `test:cursor-wiring`, and why `HOME` must be isolated on developer machines in `auto-promote-gates.test.js`.
5. **Major — `extractAffectedFiles` mutation/precedence and `affected` reuse boundary:** Specified non-mutating cloning (`trustedCwd !== toolInput.cwd`), `options.cwd > toolInput.cwd` trust precedence, and `options.affected || extractAffectedFiles(...)` reuse up front in `evaluateBlockingFloor` and `evaluateGates*Inner`.
6. **Nit — Function naming inconsistency (`evaluateUnconditionalHardFloor` vs `evaluateUnconditionalHardFloorRaw`):** Clarified that `evaluateUnconditionalHardFloor` delegates to `evaluateUnconditionalHardFloorRaw`.
7. **Nit — Gate-layer definitions:** Added inline descriptions of the unconditional hard-block floor and declarative gate layers.
