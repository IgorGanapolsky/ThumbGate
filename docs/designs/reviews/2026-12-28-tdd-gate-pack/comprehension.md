---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-28-tdd-gate-pack.md
doc_sha256: 1125ccd0ac59dfa0a9385e4b2b0c91d6570aa055e335088f6fb2732461738d4d
reviewer_run: 4f8d61d0-fec3-4317-b153-49515852514a
verdict: GO
blockers: 0
---

**What this proposes**

This document proposes adding an opt-in Test-Driven Development ("red before green") pre-action gate named `tdd-gate` as both a built-in rule pack in `scripts/skill-packs.js` and an enforcement module in `scripts/tdd-gate.js`. When enabled for a repository or session via environment variables (`THUMBGATE_TDD_GATE`, `THUMBGATE_HARD_BLOCK_GATES`) or a repo marker written by `installSkillPackRules('tdd-gate', { cwd })`, `tdd-gate` blocks production source-file edits (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`) unless a test code file has already been edited or a recognized test-runner command has been executed (even if failing/red) in that same `(session, repo)` scope. Edits to test files, documentation, configuration, and non-code assets remain allowed, and test runs are recorded in `PostToolUse` / `PostToolUseFailure` hooks via `observeToolResult` in `bin/cli.js`. The design also adds self-protection patterns in `scripts/gates-engine.js` so agents cannot tamper with `.thumbgate/skill-packs/tdd-gate.json` or `tdd-gate-state.json`.

**How the existing system works, per this document**

Per this document, ThumbGate currently checks test execution only at commit or merge time via `scripts/sequence-guard.js`, which blocks `git commit` or merge when modified files lack a subsequent passing test run (`tests_passed`), leaving agents free to edit production source files before writing or running tests. Pre-tool checks enter through `thumbgate gate-check` (`evaluateGateCheck` and `evaluateGateCheckInner` in `scripts/gate-check-core.js`), which runs `token-shunt-honesty.js`, `third-author-governance.js`, `patchedEdits(input)` decomposition for `apply_patch`, and `gatesEngine.runAsync` (backed by `scripts/gates-engine.js`, including unconditional `runHardFloor` checks and time-boxed `overriddenByOwner` overrides), then wraps the inner verdict with `withBaseline`, `strictWarningsAsk`, `forCodex`, and `withPersonOverrides`. Built-in rule packs live in `BUILTIN_PACKS` inside `scripts/skill-packs.js` and persist installed rule documents into `scripts/contextfs.js` (`contextfs`) via `registerPreventionRules`, while `bin/cli.js` exposes `observeToolResult` for `PostToolUse` / `PostToolUseFailure` events.

### Findings (All Resolved in Subsequent Doc Revision)

1. **Major** — Scratchpad note in `listSkillPacks()` (`gateId` omission vs `null`): Resolved by removing the scratchpad note and specifying `...(p.gateId ? { gateId: p.gateId } : {})`.
2. **Major** — Dual `recordTddTestEdit` explanation & `apply_patch` / `PostToolUseFailure` edit handling: Resolved by defining `observeToolResult` lifecycle (`auto-wire-hooks.js` `OBSERVE_TOOL_MATCHER` does not attach `PostToolUse` to `Edit`/`Write`) and ignoring `PostToolUseFailure` on edit tools.
3. **Major** — Undefined wrapper functions (`withBaseline`, `strictWarningsAsk`, `forCodex`, `withPersonOverrides`, `withWarnings`, `recordWarnOnlyFire`, `'ask'`): Resolved in the expanded Glossary.
4. **Major** — Invocation of `installSkillPackRules('tdd-gate', { cwd })` and `packTemplate`/`triggers` explanation: Resolved in Glossary and Key Design Choices §5.
5. **Major** — Self-protection constants (`LEARNED_RULE_STORE_FILE`, `SELF_PROTECT_CONFIG_*`, `isSelfProtectConfigPath`) and `runHardFloor` precedence: Resolved in Glossary and Key Design Choices §6.
6. **Nit** — `resolveSessionKey`, `CODEX_SANDBOX`, and non-git `repoRoot` fallback: Resolved in Glossary and Key Design Choices §4.
7. **Nit** — Internal terms (`TG-13`, `canary files`, `THUMBGATE_STRICT_ENFORCEMENT`, `metaclaw-features.test.js`, `EGM`): Resolved inline and in Glossary.

VERDICT: GO
BLOCKERS: 0
